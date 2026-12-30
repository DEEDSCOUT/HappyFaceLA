"""CI entry point. Use the checked-out build and the exact old source from local Git history."""
import argparse
import hashlib
import json
import os
import re
import runpy
import socket
import subprocess
import sys
import tempfile
import traceback
from pathlib import Path
from types import SimpleNamespace

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
OLD = "e677864b0fbe10904778dcce5ed0bfd74f5b031a"
ENV = {k: v for k, v in os.environ.items() if k.upper() in {
    "PATH", "SYSTEMROOT", "TMPDIR", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
    "COMSPEC", "PATHEXT", "CI"}}
ENV.update({"GIT_ALLOW_PROTOCOL": "file", "GIT_TERMINAL_PROMPT": "0", "ASTRO_TELEMETRY_DISABLED": "1",
            "PUBLIC_TURNSTILE_SITE_KEY": "test-qualification", "HFLA_INTAKE_V2_ENABLED": "true",
            "HFLA_CPF_PRODUCTION_GOOGLE": "approved"})


def run(root, *argv):
    return subprocess.run(argv, cwd=root, env=ENV, check=True, text=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE).stdout.strip()


def git(root, *argv):
    return run(root, "git", "-c", "core.autocrlf=false", "--no-lazy-fetch", "--no-optional-locks", *argv)


def sample(root, revision):
    assert git(root, "rev-parse", "HEAD") == revision
    assert not git(root, "status", "--porcelain", "--untracked-files=no")
    assert Path(git(root, "rev-parse", "--show-toplevel")).resolve() == root
    dist = root / "dist"
    assert json.loads((dist / "build-manifest.json").read_bytes())["gitCommit"] == revision
    headers = (dist / "_headers").read_text(encoding="utf8").splitlines()
    line = headers.index("/plan-my-party/") + 1
    assert headers[line].startswith("  Content-Security-Policy: ") and headers[line + 1] == "  X-HFLA-Release: " + revision
    planner = dist / "plan-my-party/index.html"
    html = planner.read_text(encoding="utf8")
    assert "data-auto-coverage" in html and "data-demo" not in html
    scripts = re.findall(r'<script[^>]+src="(/_astro/IntakeV2\.[^"]+\.js)"', html)
    assert len(scripts) == 1
    files = [dist / "_headers", planner, *(dist / "_astro").rglob("*")]
    assert all(p.resolve().is_relative_to(dist) and not p.is_symlink() for p in files)
    inventory = {p.relative_to(dist).as_posix(): hashlib.sha256(p.read_bytes()).hexdigest()
                 for p in files if p.is_file()}
    assert scripts[0][1:] in inventory
    return SimpleNamespace(root=root, revision=revision, csp=headers[line].split(": ", 1)[1],
                           script=scripts[0], inventory=inventory)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--engine", choices=("chromium", "webkit"), required=True)
    args = parser.parse_args()
    assert Path.cwd().resolve() == ROOT
    suite = runpy.run_path(str(HERE / "safe-retry.py"))
    guard = runpy.run_path(str(HERE / "recovery-webkit.py"))
    locked = runpy.run_path(str(HERE / "intake-recovery.py"))
    assert len(suite["CASES"]) == 9
    current = sample(ROOT, git(ROOT, "rev-parse", "HEAD"))
    git(ROOT, "merge-base", "--is-ancestor", OLD, current.revision)
    scratch = ROOT / ".astro"
    scratch.mkdir(exist_ok=True)
    assert scratch.resolve().parent == ROOT and not scratch.is_symlink()
    passed = 0
    with tempfile.TemporaryDirectory(dir=scratch, prefix="safe-retry-") as path:
        # Local shared objects, a detached checkout and the installed compiler.
        # No registry, remote fetch, private sample, external verifier or checkout mutation.
        previous = Path(path) / "old"
        git(ROOT, "clone", "--local", "--shared", "--no-checkout", "-q", str(ROOT), str(previous))
        git(previous, "config", "core.longpaths", "true")
        git(previous, "checkout", "-q", "--detach", OLD)
        run(previous, "node", str(ROOT / "node_modules/astro/bin/astro.mjs"), "build", "--silent")
        run(previous, "node", "scripts/build-manifest.mjs")
        run(previous, "node", "scripts/compile-csp.mjs", "dist")
        old = sample(previous, OLD)
        assert old.script != current.script
        with socket.socket() as deny, sync_playwright() as driver:
            if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
                deny.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            deny.bind(("127.0.0.1", 0))
            proxy = {"server": "http://127.0.0.1:" + str(deny.getsockname()[1])}
            browser = getattr(driver, args.engine).launch(headless=True, proxy=proxy)
            try:
                guard["negative_control"](browser)
                print(args.engine, browser.version, "both probes denied", flush=True)
                for earlier in (True, False):
                    for case in suite["CASES"]:
                        count = suite["trial"](browser, locked, old, current, earlier, case)
                        passed += 1
                        print("PASS", "old-first" if earlier else "new-first", case, "receipts", count, flush=True)
            finally:
                browser.close()
        for build in (old, current):
            assert sample(build.root, build.revision) == build
    assert passed == 18
    print("PASS", args.engine, "18 mixed-version cases, 0 outbound requests")


if __name__ == "__main__":
    if not sys.dont_write_bytecode or sys.flags.optimize:
        raise SystemExit("Run with -B and assertions enabled")
    try:
        main()
    except Exception as exc:
        frames = [(Path(f.filename).name, f.lineno) for f in traceback.extract_tb(exc.__traceback__)
                  if Path(f.filename).resolve().parent == HERE]
        print("FAIL isolated mixed-version retry", type(exc).__name__, frames)
        sys.exit(1)
