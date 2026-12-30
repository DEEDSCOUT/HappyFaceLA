"""Supplemental Windows WebKit transport for the locked intake-recovery.py scenarios."""
import argparse
import hashlib
import runpy
import socket
import sys
import traceback
from collections import Counter
from pathlib import Path

from playwright.sync_api import sync_playwright


class GuardedBrowser:
    """Windows WebKit rejects offline navigation before Playwright can intercept."""

    def __init__(self, browser):
        self.browser = browser
        self.seen = Counter()
        self.routed = Counter()
        self.escapes = []

    def new_context(self, *, offline, **options):
        assert offline is True and options["service_workers"] == "block"
        ctx = self.browser.new_context(accept_downloads=False, **options)

        def blocked(route):
            self.escapes.append("unhandled")
            route.abort("blockedbyclient")

        ctx.route("**/*", blocked)
        ctx.on("request", lambda request: self.seen.update([(request.method, request.url)]))
        ctx.on("response", lambda response: self.escapes.append("network") if response.server_addr() else None)
        counts = self.routed

        class Routed:
            def route(self, pattern, intercept):
                assert pattern == "**/*"

                def record(route):
                    counts.update([(route.request.method, route.request.url)])
                    return intercept(route)

                ctx.route(pattern, record)

            def __getattr__(self, name):
                return getattr(ctx, name)

        return Routed()


def negative_control(browser):
    ctx = browser.new_context(service_workers="block", accept_downloads=False)
    denied, replies = [], []
    ctx.route("**/*", lambda route: (denied.append(route.request.url), route.abort("blockedbyclient")))
    ctx.route_web_socket("**/*", lambda ws: (replies.append("socket"), ws.close()))
    ctx.on("response", lambda _: replies.append("response"))
    try:
        probes = ["https://offline.invalid/probe", "https://happyfacesla.com/not-listed.js"]
        blocked = ctx.new_page().evaluate("""urls => Promise.all(urls.map(url =>
            fetch(url, {mode:'no-cors'}).then(() => false, () => true)))""", probes)
        assert sorted(denied) == sorted(probes) and all(blocked) and not replies
    finally:
        ctx.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fallback", type=Path)
    args = parser.parse_args()
    here = Path(__file__).resolve().parent
    test = here / "intake-recovery.py"
    handler = here / "recovery-handler.mjs"
    assert hashlib.sha256(test.read_bytes()).hexdigest() == "bd15967e44b204ccd32f17d7d9d7b93ffcf354dc035369adb085694a3a2be206"
    assert hashlib.sha256(handler.read_bytes()).hexdigest() == "154cf3d0a7c95067f2332ee886d9829e9388f4f7f1482f5fecc91eaa58da0b9e"
    locked = runpy.run_path(str(test))
    current = Path("dist").resolve()
    pairs = [(current, current)] if not args.fallback else [(current, args.fallback.resolve()),
                                                           (args.fallback.resolve(), current)]
    failures = 0
    # Keep a loopback port reserved and deliberately never listen or accept.
    with socket.socket() as deny, sync_playwright() as driver:
        deny.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        deny.bind(("127.0.0.1", 0))
        proxy = {"server": "http://127.0.0.1:" + str(deny.getsockname()[1])}
        browser = driver.webkit.launch(headless=True, proxy=proxy)
        guard = GuardedBrowser(browser)
        try:
            negative_control(browser)
            print("WebKit", browser.version, "blocked both probes")
            for i, (source, destination) in enumerate(pairs):
                for case in locked["SCENARIOS"]:
                    try:
                        locked["run"](guard, source, destination, case)
                        print("PASS", i, case, flush=True)
                    except Exception as exc:
                        failures += 1
                        lines = [f.lineno for f in traceback.extract_tb(exc.__traceback__) if Path(f.filename) == test]
                        print("FAIL", i, case, type(exc).__name__, lines, flush=True)
                    assert not guard.escapes and guard.seen == guard.routed
        finally:
            browser.close()
        print("Intercepted", guard.routed.total(), "network responses", len(guard.escapes), "failures", failures)
    return int(bool(failures))


if __name__ == "__main__":
    if not sys.dont_write_bytecode or sys.flags.optimize:
        raise SystemExit("Run with -B and enabled assertions")
    sys.exit(main())
