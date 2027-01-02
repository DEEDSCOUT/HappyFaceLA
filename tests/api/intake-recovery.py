"""Run python -B tests/api/intake-recovery.py [--fallback SECOND_DIST] on compiled five-step V2 builds."""
import argparse
import json
import os
import re
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path
from shutil import which
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ORIGIN = "https://happyfacesla.com"
PLANNER = "/plan-my-party/"
FORM = "form[data-planner][data-mounted]"
CHOICE = "[data-attempt-choice]"
RETRY = "hfla_intake_retry_v1:" + PLANNER
WIDGET = """window.turnstile = {
  render(host, config) { this.cb = config.callback; this.reset(); return 'synthetic'; },
  reset() { this.cb(crypto.randomUUID()); }
};"""
SCENARIOS = ("retry", "reload", "tabs", "race", "different", "legacy", "expired",
             "blocked-session", "no-storage", "stale-choice")


def prepare(page, restored=False):
    page.goto(ORIGIN + PLANNER)
    form = page.locator(FORM)
    form.wait_for()
    if page.locator("[data-reject]").is_visible():
        page.locator("[data-reject]").click()
    assert form.locator("[data-panel]").count() == 5
    assert form.get_attribute("data-demo") is None

    def field(name):
        return form.locator(f"[name={name}]")

    def address():
        field("city").fill("TestCity")
        field("zip").fill("90001")

    if restored:
        assert form.locator('[data-panel="5"]').is_visible()
        assert not field("email").input_value() and not field("consent").is_checked()
        assert not field("city").input_value() and not field("zip").input_value()
        address()
    else:
        advance = form.locator("[data-next]").click
        field("eventType").select_option("birthday-party")
        form.locator('[name=services][value="face-painting"]').check()
        advance()
        field("eventDate").fill(str(date.today() + timedelta(days=45)))
        field("startTime").select_option("15:15")
        field("endTime").select_option("16:45")
        address()
        advance()
        field("children").fill("24")
        advance()
        for value in ("recommended", "limited"):
            form.locator(f"[name=coverageChoice][value={value}]").check()
        advance()
    assert field("startTime").input_value() == "15:15" and field("endTime").input_value() == "16:45"
    assert "Please quote separately" in form.locator("[data-summary]").inner_text()
    field("firstName").fill("Synthetic")
    field("lastName").fill("Fixture")
    field("email").fill("fixture@example.test")
    field("consent").check()
    page.wait_for_function("() => !!window.turnstile?.cb")
    return form


def run(browser, source, destination, case):
    env = {k: os.environ[k] for k in ("PATH", "SystemRoot", "TEMP", "TMP") if k in os.environ}
    command = [which("node"), "--permission", "--allow-fs-read=.", "--no-warnings",
               "tests/api/recovery-handler.mjs"]
    proc = subprocess.Popen(command, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    ctx = browser.new_context(service_workers="block", viewport={"width": 390, "height": 844}, offline=True)
    ctx.set_default_timeout(4500)
    faults, keys, results, waiting = [], [], [], []
    build = source

    def send(route):
        proc.stdin.write(route.request.post_data + "\n")
        proc.stdin.flush()
        result = json.loads(proc.stdout.readline())
        results.append(result)
        return result

    def intercept(route):
        request = route.request
        path = urlsplit(request.url).path
        if (request.method == "GET" and request.url == ORIGIN + "/api/measurement-policy"
                and request.resource_type == "fetch" and "referer" not in request.headers and request.post_data is None):
            return route.fulfill(json={"california": False, "gpc": False}, headers={"cache-control": "no-store"})
        if request.url == "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit":
            return route.fulfill(body=WIDGET, content_type="application/javascript")
        if request.method == "GET" and request.url.startswith(ORIGIN + "/"):
            file = (build / path.lstrip("/") / "index.html" if path == PLANNER else build / path.lstrip("/")).resolve()
            if file.is_relative_to(build) and file.is_file():
                return route.fulfill(path=file)
        if request.method == "POST" and request.url == ORIGIN + "/api/quote-request":
            body = request.post_data_json
            assert body["coverageChoices"] == ["recommended", "limited"]
            assert (body["startTime"], body["endTime"]) == ("15:15", "16:45")
            keys.append(body["quoteRequestIdempotencyKey"])
            if len(keys) == 1 and case == "race":
                waiting.append(route)
                return
            result = send(route)
            if len(keys) == 1:
                return route.abort("connectionreset")
            return route.fulfill(status=result["status"], json=result["reply"], headers={"Cache-Control": "no-store"})
        faults.append("unexpected request")
        return route.abort()

    ctx.route("**/*", intercept)
    ctx.route_web_socket("**/*", lambda ws: (faults.append("socket"), ws.close()))
    ctx.on("weberror", lambda _: faults.append("script"))
    if case in ("blocked-session", "no-storage"):
        deny = ["sessionStorage", "localStorage"]
        if case == "no-storage":
            deny.append("indexedDB")
        ctx.add_init_script("for (const name of " + json.dumps(deny) +
                            ") Object.defineProperty(window,name,{get(){throw new DOMException('denied')}})")
    try:
        page = ctx.new_page()
        first = prepare(page)
        first.locator("[data-send]").click()
        if case == "no-storage":
            page.locator(CHOICE + " [data-separate]").click()
        if case == "race":
            for _ in range(80):
                if waiting:
                    break
                page.wait_for_timeout(25)
            assert len(waiting) == 1
        else:
            first.locator("[data-error]").wait_for(state="visible")
            assert results[0]["status"] == 200 and results[0]["receipts"] == 1
        if case == "legacy":
            # A legacy tab has the session retry record and no shared ledger.
            assert page.evaluate("k => !!sessionStorage.getItem(k)", RETRY)
            page.evaluate("""async () => { for (const {name} of await indexedDB.databases())
               await new Promise((ok, fail) => {
                 const q = indexedDB.deleteDatabase(name); q.onsuccess = ok; q.onerror = fail;
               }); }""")
        build = destination
        if case == "expired":
            page.add_init_script("const base = Date.now; Date.now = () => base() + 86400000")
        if case in ("reload", "legacy", "expired", "blocked-session", "no-storage"):
            retry = prepare(page, restored=case in ("reload", "legacy"))
        elif case in ("tabs", "race", "stale-choice"):
            page = ctx.new_page()
            retry = prepare(page)
        else:
            retry = first
        if case == "different":
            retry.locator("[name=firstName]").fill("Second")
        if case == "retry":
            assert first.locator("[data-error]").text_content().strip()
        retry.locator("[data-send]").click()
        dialog = page.locator(CHOICE)
        if case not in ("retry", "reload", "legacy"):
            dialog.wait_for()
            assert len(keys) == 1
            if case in ("expired", "no-storage"):
                assert not dialog.locator("[data-resume]").is_visible()
                dialog.locator("[data-cancel]").click()
                assert retry.locator("[name=email]").input_value() and len(keys) == 1
                retry.locator("[data-send]").click()
                dialog.locator("[data-separate]").click()
            elif case == "stale-choice":
                third = ctx.new_page()
                other = prepare(third)
                other.locator("[data-send]").click()
                third.locator(CHOICE + " [data-separate]").click()
                other.locator("[data-success]").wait_for()
                previous = dialog.element_handle()
                dialog.locator("[data-separate]").click()
                previous.wait_for_element_state("hidden")
                page.wait_for_function("""() => document.querySelector('[data-attempt-choice]') ||
                   document.querySelector('form[data-planner] [data-error]').textContent""")
                assert len(keys) == 2 and keys[0] != keys[1] and results[-1]["receipts"] == 2
                return
            else:
                dialog.locator("[data-resume]").click()
                if case == "different":
                    page.wait_for_function("""() => document.querySelector('form[data-planner] [data-error]').textContent
                       && !document.querySelector('form[data-planner] [data-send]').disabled""")
                    assert results[-1]["status"] == 409 and results[-1]["receipts"] == 1
                    assert keys[0] == keys[1]
                    retry.locator("[data-send]").click()
                    dialog.locator("[data-separate]").click()
        success = retry.locator("[data-success]")
        success.wait_for()
        assert success.evaluate("el => el === document.activeElement")
        assert not retry.locator("[data-error]").text_content().strip()
        assert retry.locator("[aria-invalid=true]").count() == 0
        if case == "race":
            result = send(waiting[0])
            waiting[0].fulfill(status=result["status"], json=result["reply"])
            first.locator("[data-success]").wait_for()
        separate = case in ("different", "expired", "no-storage")
        assert len(keys) == (3 if case == "different" else 2)
        assert len(set(keys)) == results[-1]["receipts"] == (2 if separate else 1)
        assert results[-1]["status"] == 200
        assert results[-1]["reply"]["duplicate"] is (not separate)
        if not separate:
            assert results[-1]["reply"]["leadId"] == results[0]["reply"]["leadId"]
        if case == "tabs":
            # Only an opaque random handle and its expiry belong to shared storage.
            state = page.evaluate("""async () => {
              const entries = [];
              for (const {name} of await indexedDB.databases()) {
                const open = indexedDB.open(name);
                const db = await new Promise(ok => { open.onsuccess = () => ok(open.result); });
                for (const store of db.objectStoreNames) {
                  const data = db.transaction(store).objectStore(store).getAll();
                  entries.push(...await new Promise(ok => { data.onsuccess = () => ok(data.result); }));
                }
                db.close();
              }
              return JSON.stringify([localStorage, entries]);
            }""")
            assert not re.search("Synthetic|Fixture|TestCity|90001|15:15|16:45|example.test|digest|[0-9a-f]{64}", state, re.I)
    finally:
        ctx.close()
        proc.stdin.close()
        assert proc.wait(timeout=5) == 0 and not faults


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--fallback", type=Path)
    parser.add_argument("--engine", choices=("chromium", "webkit"), default="chromium")
    args = parser.parse_args()
    current = Path("dist").resolve()
    pairs = [(current, current)] if not args.fallback else [(current, args.fallback.resolve()),
                                                           (args.fallback.resolve(), current)]
    failed = []
    with sync_playwright() as driver:
        browser = getattr(driver, args.engine).launch(headless=True)
        try:
            for i, (source, destination) in enumerate(pairs):
                for case in SCENARIOS:
                    try:
                        run(browser, source, destination, case)
                        print("PASS", i, case, flush=True)
                    except Exception as exc:
                        tb = exc.__traceback__
                        lines = []
                        while tb:
                            if Path(tb.tb_frame.f_code.co_filename).name == Path(__file__).name:
                                lines.append(tb.tb_lineno)
                            tb = tb.tb_next
                        failed.append((i, case, type(exc).__name__, lines))
                        print("FAIL", failed[-1], flush=True)
        finally:
            browser.close()
    return int(bool(failed))


if __name__ == "__main__":
    if not sys.dont_write_bytecode or sys.flags.optimize:
        raise SystemExit("Run with -B and enabled assertions")
    sys.exit(main())
