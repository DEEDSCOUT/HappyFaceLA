"""Run python -B tests/api/safe-retry.py --help. Private offline legacy-to-guarded migration."""
import argparse
import json
import os
import runpy
import socket
import subprocess
import sys
import traceback
from pathlib import Path
from shutil import which
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

HERE = Path(__file__).resolve().parent
CASES = ("fresh", "preopen", "reload", "before-write", "concurrent", "gpc", "different", "separate", "denied")
BASELINE = "1f67afd080b4d14e2414ec83fa329ee13f980844"
PIN = "fhFFErl23qXqqQLzg4uPy1+rS6VoZWIxYiGfumMtns0="
SWITCH = "5c140712ba9b4c1972147db33d1e727034973df91a3bf2e8320fc7c2c78eb806"


def launch(old):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "TMP", "TEMP") if k in os.environ}
    cmd = [which("node"), "--no-warnings", "tests/api/safe-retry-d1.mjs", "--pipe", str(old.root)]
    return subprocess.Popen(cmd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)


def trial(browser, locked, old, current, older_first, case):
    origin, planner, choice = locked["ORIGIN"], locked["PLANNER"], locked["CHOICE"]
    a, b = (old, current) if older_first else (current, old)
    proc = launch(old)
    ctx = browser.new_context(offline=browser.browser_type.name == "chromium", accept_downloads=False,
                              service_workers="block", viewport={"width": 390, "height": 844})
    ctx.set_default_timeout(14000)
    if case == "gpc":
        ctx.add_init_script("Object.defineProperty(navigator,'globalPrivacyControl',{value:true})")
        ctx.set_extra_http_headers({"Sec-GPC": "1"})
    if case == "denied":
        ctx.add_init_script("""for (const name of ['sessionStorage','localStorage','indexedDB'])
            Object.defineProperty(window,name,{get(){throw new DOMException('denied')}})""")
    pages, requests, sent, seen, routed, faults, answers, pending = {}, [], [], [], [], [], [], []
    total = 0

    def d1(orders):
        nonlocal total
        proc.stdin.write(json.dumps(orders) + "\n")
        proc.stdin.flush()
        result = json.loads(proc.stdout.readline())
        assert not result["blocked"] and len(result["responses"]) == len(orders)
        total = result["receipts"]
        answers.extend(result["responses"])
        return result["responses"]

    def respond(route, result):
        route.fulfill(status=result["status"], json=result["reply"], headers={"Cache-Control": "no-store"})

    def intercept(route):
        req = route.request
        routed.append((req.method, req.url))
        sample = pages[req.frame.page]
        if (req.method == "GET" and req.url == origin + "/api/measurement-policy" and req.resource_type == "fetch"
                and "referer" not in req.headers and req.post_data is None):
            return route.fulfill(json={"california": False, "gpc": req.headers.get("sec-gpc") == "1"},
                                 headers={"cache-control": "no-store"})
        if req.method == "GET" and req.url == "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit":
            return route.fulfill(body=locked["WIDGET"], content_type="application/javascript")
        if req.method == "GET" and req.url.startswith(origin + "/"):
            dist = sample.root / "dist"
            path = urlsplit(req.url).path
            if path == planner:
                return route.fulfill(path=dist / "plan-my-party/index.html",
                                     headers={"Content-Security-Policy": sample.csp, "X-HFLA-Release": sample.revision})
            file = (dist / path.lstrip("/")).resolve()
            if file.is_file() and file.is_relative_to(dist):
                if path == sample.script:
                    requests.append(sample.revision)
                return route.fulfill(path=file)
        if req.method == "POST" and req.url == origin + "/api/quote-request":
            body = req.post_data_json
            assert (body["startTime"], body["endTime"]) == ("15:15", "16:45")
            assert body["coverageChoices"] == ["recommended", "limited"]
            assert body["quotePolicy"] == "capacity-v2.1" and body["consent"] is True
            assert not any(v == "granted" for v in body["wave4"]["consent"].values())
            assert not body["wave4"].get("first") and not body["wave4"].get("latest")
            headers = {k: v for k, v in req.all_headers().items()
                       if k in ("origin", "content-type", "sec-fetch-site", "sec-fetch-mode",
                                "sec-fetch-dest", "referer", "sec-gpc")}
            assert headers["origin"] == origin
            server = "old" if older_first and not sent and case != "concurrent" else "new"
            item = {"server": server, "body": body, "headers": headers}
            sent.append(body["quoteRequestIdempotencyKey"])
            if len(sent) == 1:
                if case == "concurrent":
                    pending.append((route, item))
                    return
                if case != "before-write":
                    d1([item])
                return route.abort("connectionreset")
            if pending:
                first, other = pending.pop()
                one, two = d1([other, item])
                respond(first, one)
                return respond(route, two)
            return respond(route, d1([item])[0])
        faults.append("unmatched")
        route.abort("blockedbyclient")

    ctx.route("**/*", intercept)
    ctx.route_web_socket("**/*", lambda ws: (faults.append("socket"), ws.close()))
    ctx.on("request", lambda req: seen.append((req.method, req.url)))
    ctx.on("response", lambda r: faults.append("network") if r.server_addr() else None)
    ctx.on("weberror", lambda _: faults.append("script"))

    def prepare(page, sample, restored=False):
        pages[page] = sample
        form = locked["prepare"](page, restored)
        assert requests[-1] == sample.revision
        assert page.evaluate("p => [...document.scripts].some(s => s.getAttribute('src') === p)", sample.script)
        return form

    def send(form):
        form.locator("[data-send]").click()

    def success(form):
        result = form.locator("[data-success]")
        result.wait_for()
        assert result.evaluate("el => document.activeElement === el")
        assert not form.locator("[data-error]").text_content().strip()
        assert not form.locator("[aria-invalid=true]").count()

    def failure(form):
        error = form.locator("[data-error]")
        form.locator("[data-error]:visible, [data-success]:visible").first.wait_for()
        assert error.is_visible(), "No visible error on uncertain attempt"
        assert error.text_content().strip() and not form.locator("[data-success]").is_visible()
        assert form.locator("[name=email]").input_value()
        return error.text_content().strip()

    def outcome():
        return [r["status"] for r in answers]

    expected = 1
    try:
        first = ctx.new_page()
        original = prepare(first, a)
        if case in ("preopen", "concurrent"):
            other = ctx.new_page()
            retry = prepare(other, b)
        send(original)
        if case == "denied" and a is current:
            first.locator(choice + " [data-separate]").click()
        if case == "concurrent":
            for _ in range(200):
                if pending:
                    break
                first.wait_for_timeout(20)
            assert pending and not answers
        else:
            failure(original)
            assert total == int(case != "before-write")
            assert outcome() == ([] if case == "before-write" else [200])
        assert len(sent) == 1

        if case == "reload":
            other = first
            retry = prepare(other, b, True)
        elif case not in ("preopen", "concurrent"):
            other = ctx.new_page()
            retry = prepare(other, b)
        if case == "different":
            retry.locator("[name=specialRequests]").fill("A second event")
        send(retry)

        if case == "denied" and b is current:
            dialog = other.locator(choice)
            assert not dialog.locator("[data-resume]").count()
            dialog.locator("[data-cancel]").click()
            assert len(sent) == 1 and total == 1 and not retry.locator("[data-success]").is_visible()
            assert retry.locator("[name=email]").input_value()
        elif case == "concurrent":
            for _ in range(300):
                if len(answers) == 2:
                    break
                other.wait_for_timeout(25)
            assert len(set(sent)) == 2 and total == 1 and sorted(outcome()) == [200, 409]
            winner, loser = (original, retry) if outcome()[0] == 200 else (retry, original)
            success(winner)
            assert "contact" in failure(loser).lower()
        elif case in ("before-write", "reload", "different"):
            success(retry)
            expected = 2 if case == "different" else 1
            assert total == expected and outcome() == ([200] if case == "before-write" else [200, 200])
            assert len(set(sent)) == (1 if case == "reload" else 2)
            assert answers[-1]["reply"]["duplicate"] is (case == "reload")
            assert len({r["reply"]["leadId"] for r in answers}) == expected
        else:
            # A second key cannot prove who submitted an identical request.
            # This tab must get neither a duplicate receipt nor a false success.
            assert "contact" in failure(retry).lower()
            assert len(set(sent)) == 2 and total == 1 and outcome() == [200, 409]
            if case == "separate":
                # Only the supported UI can communicate the separate decision.
                page = other if b is current else ctx.new_page()
                form = retry if b is current else prepare(page, current)
                send(form)
                page.locator(choice + " [data-separate]").click()
                success(form)
                expected = 2
                assert len(set(sent)) == 3 and outcome() == [200, 409, 200] and total == 2
                assert answers[-1]["reply"]["leadId"] != answers[0]["reply"]["leadId"]
            if case != "denied":
                # Preserve the original tab identity, including across a real
                # change of handler, even with a conflicting third tab.
                active = prepare(first, current, True) if a is old else original
                send(active)
                success(active)
                assert sent[-1] == sent[0] and total == expected and answers[-1]["reply"]["duplicate"]
                assert answers[-1]["reply"]["leadId"] == answers[0]["reply"]["leadId"]
        d1([])  # close and reopen the independent local D1 replica
        assert total == expected
        return total
    finally:
        ctx.close()
        proc.stdin.close()
        assert proc.wait(timeout=15) == 0 and not faults and sorted(seen) == sorted(routed)


def main():
    parser = argparse.ArgumentParser(description="Use existing committed recovery controls and detached distributions.")
    parser.add_argument("--engine", choices=("chromium", "webkit"), required=True)
    parser.add_argument("--controls", type=Path, required=True, help="504db14e recover checkout")
    parser.add_argument("--samples", type=Path, required=True, help="Parent of pinned v2-e677864b and v2-1f67afd0")
    parser.add_argument("--candidate", type=Path, help="Clean current candidate checkout with compiled dist")
    parser.add_argument("--revision", default=BASELINE)
    parser.add_argument("--inventory", default=PIN)
    parser.add_argument("--adapter", type=Path, help="Regenerated five-step alternative, test all locked scenarios")
    parser.add_argument("--adapter-revision")
    parser.add_argument("--adapter-inventory")
    args = parser.parse_args()
    switch = args.controls / "tests/api/recovery-switch.py"
    import hashlib
    assert hashlib.sha256(switch.read_bytes()).hexdigest() == SWITCH
    controls = runpy.run_path(str(switch))
    for name, digest in controls["LOCKS"].items():
        assert controls["sha"](HERE / name) == digest
    guard = runpy.run_path(str(HERE / "recovery-webkit.py"))
    locked = runpy.run_path(str(HERE / "intake-recovery.py"))
    check = controls["verify"]
    old = check(args.samples / "v2-e677864b", controls["BASE"])
    current = check(args.candidate or args.samples / "v2-1f67afd0", args.revision, args.inventory)
    samples = [old, current]
    if args.adapter:
        assert args.adapter_inventory and args.adapter_revision
        adapter = check(args.adapter, args.adapter_revision, args.adapter_inventory)
        samples.append(adapter)
    passed, failed = 0, 0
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
                for case in CASES:
                    try:
                        count = trial(browser, locked, old, current, earlier, case)
                        passed += 1
                        print("PASS", "old-first" if earlier else "new-first", case, "receipts", count, flush=True)
                    except Exception as exc:
                        failed += 1
                        trace = [frame.lineno for frame in traceback.extract_tb(exc.__traceback__)
                                 if Path(frame.filename).resolve() == Path(__file__).resolve()]
                        print("FAIL", "old-first" if earlier else "new-first", case, type(exc).__name__, trace, flush=True)
            if args.adapter:
                for a, b in ((current, adapter), (adapter, current)):
                    for case in controls["CASES"]:
                        count = controls["trial"](browser, locked, current.root, a, b, case, False)
                        print("PASS bridge", a.revision[:8], b.revision[:8], case, "receipts", count, flush=True)
                        passed += 1
        finally:
            browser.close()
    for sample in samples:
        assert check(sample.root, sample.revision, sample.inventory) == sample
    expected = 2 * len(CASES) + (2 * len(controls["CASES"]) if args.adapter else 0)
    print("Completed", passed, "of", expected, "failed", failed, flush=True)
    return int(bool(failed) or passed != expected)


if __name__ == "__main__":
    if not sys.dont_write_bytecode or sys.flags.optimize:
        raise SystemExit("Run with -B and assertions enabled")
    sys.exit(main())
