"""Local V2 conversion proof for the compiled planner.

Build dist/ with HFLA_INTAKE_V2_ENABLED=true, HFLA_CPF_PRODUCTION_GOOGLE=approved,
PUBLIC_TURNSTILE_SITE_KEY=test-qualification and HFLA_LOCAL_DEMO unset.
Run python -B tests/api/v2-conversion.py.
The browser GET is intercepted, the loader is inert, and only a private pipe
reaches local workerd. The proof ends at the first-party command queue.
"""
import argparse
from contextlib import contextmanager
from datetime import date, timedelta
import json
import os
import re
from shutil import which
import socket
import subprocess
import sys
from threading import Timer
from urllib.parse import urlencode, urlsplit

from playwright.sync_api import sync_playwright

from planner_parent import (CLAIM, DENIED, EVENT, FINISH, GRANTED, LOCATION, MIME, ORIGIN, PLANNER, QUOTE, ROOT,
                            approved_file, destination, documents, require, verify_campaign, wait_javascript)
from stage_a_preview import ORIGIN_POLICY

CHALLENGE = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
WIDGET = """
window.turnstile = {
  render(element, options) {
    if (options.action !== 'intake_v2' || options.sitekey !== 'test-qualification')
      throw Error('unexpected offline widget settings');
    setTimeout(() => {
      options.callback('offline-widget-v2-synthetic-response');
      window.__widgetReady = true;
    }, 0);
    return 'offline-widget';
  },
  reset() {}
};
"""
UTMS = dict(utm_source="testsearch", utm_medium="testclick", utm_campaign="testparty",
            utm_term="safeterm", utm_content="hero_a", utm_id="testgroup",
            utm_source_platform="testplatform", utm_creative_format="testformat",
            utm_marketing_tactic="testtactic")


@contextmanager
def handlers():
    # Do not pass deployment credentials, provider settings or browser state.
    env = {k: os.environ[k] for k in ("SystemRoot", "TEMP", "TMP", "PATH") if k in os.environ}
    command = [which("node"), "tests/api/v2-conversion-workerd.mjs", "--pipe"]
    with subprocess.Popen(command, cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, encoding="utf8") as proc:
        def send(path, headers, body):
            timer = Timer(30, proc.kill)
            timer.start()
            try:
                proc.stdin.write(json.dumps(dict(path=path, headers=headers, body=body)) + "\n")
                proc.stdin.flush()
                line = proc.stdout.readline()
                require(line, "isolated-handler")
                return json.loads(line)
            finally:
                timer.cancel()
        try:
            yield send
        finally:
            proc.stdin.close()
            try:
                status = proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                proc.kill()
                raise AssertionError("worker-timeout") from None
            if status:
                for message in proc.stderr:
                    if re.fullmatch(r"FAIL local V2 workerd line \d+", message.strip()):
                        print(message.strip(), file=sys.stderr)
                if sys.exc_info()[0] is None:
                    raise AssertionError("worker-exit")


def check_attribution(snapshot, touch, granted):
    require(snapshot["consent"] == (GRANTED if granted else DENIED), "consent")
    for key in ("first", "latest"):
        require(snapshot[key]["params"] == touch if granted else snapshot[key] is None, "attribution")


def inspect_queue(page, target, touch, granted, receipt=None):
    commands = page.evaluate("q => Array.from(window[q] || [], c => Array.from(c))", target["queue"])
    if not granted:
        require(not commands, "denied-signals")
        return
    require(commands[:4] == [["consent", "default", DENIED], ["set", "ads_data_redaction", True],
                             ["set", "url_passthrough", False], ["consent", "update", GRANTED]], "grant-order")
    require(commands[4][0] == "js" and commands[5][:2] == ["config", target["measurement"]], "destination")
    config = commands[5][2]
    require(config["page_location"] == LOCATION and config["page_referrer"] == config["page_title"] == ""
            and config["send_page_view"] is False, "page-location")
    raw = json.dumps(commands, default=str)
    require(not re.search(r"fixture|synthetic|testcity|private-query|example\.test|conversion_permit|"
                          r"gclid|[gw]braid|utm_|[?&#]", raw, re.I), "queue-privacy")
    verify_campaign(commands, touch)
    conversions = []
    for kind, name, params in commands[6:]:
        require(kind == "event" and params["send_to"] == target["measurement"], "event-destination")
        require(params.get("page_location", config["page_location"]) == LOCATION, "event-location")
        if name == EVENT:
            require(receipt and receipt["conversion_eligible"], "premature-conversion")
            lead = receipt["lead_id"]
            expected = dict(send_to=target["measurement"], lead_id=lead, event_id=lead,
                            transaction_id=lead, click_evidence="google_marker")
            if "page_location" in params:
                expected["page_location"] = LOCATION
            require(params == expected, "conversion-fields")
            conversions.append(name)
        else:
            require(name not in ("generate_lead", "hire_face_painter_form_submit")
                    and not {"lead_id", "event_id", "transaction_id"}.intersection(params), "extra-conversion")
    require(len(conversions) == int(receipt is not None), "conversion-count")
    require(sum(c[1] == "page_view" for c in commands[6:]) == 1, "page-views")


def fill_planner(page, press):
    form = page.locator("form[data-intake-v2][data-planner]")
    form.wait_for()
    require(form.get_attribute("data-demo") is None, "demo-build")

    def enter(name, value):
        control = form.locator(f'[name="{name}"]')
        if control.evaluate("el => el.tagName === 'SELECT'"):
            control.select_option(value)
        else:
            control.fill(value)

    def advance():
        press(form.locator("button[data-next]:visible"))

    enter("eventType", "birthday-party")
    form.locator('[name="services"][value="face-painting"]').check()
    advance()
    enter("eventDate", str(date.today() + timedelta(days=45)))
    enter("startTime", "09:00")
    enter("endTime", "11:00")
    enter("city", "TestCity")
    enter("zip", "90001")
    advance()
    enter("children", "40")
    require(form.locator("[data-mix]").is_hidden() and form.evaluate("""form => {
        const data = new FormData(form);
        return data.getAll('allServices').join() === 'yes' &&
               data.getAll('staffingModel').join() === 'multi_skill';
    }"""), "single-service")
    advance()
    option = form.locator('[name="coverageChoice"][value="recommended"]')
    option.check()
    require("2 artists" in option.locator("..").inner_text(), "coverage")
    advance()
    summary = form.locator("[data-summary]")
    summary.wait_for()
    require("2 artists" in summary.inner_text(), "summary")
    enter("firstName", "Synthetic")
    enter("lastName", "Fixture")
    phone = form.locator('[name="phone"]')
    enter("preferredContactMethod", "text")
    require(phone.evaluate("n => n.required && n.validity.valueMissing"), "text-phone-required")
    enter("preferredContactMethod", "email")
    require(phone.evaluate("n => !n.required && n.validity.valid"), "email-phone-optional")
    enter("email", "fixture@example.test")
    form.locator('[name="consent"]').check()
    wait_javascript(page, "() => window.__widgetReady === true")
    require(form.locator("[data-challenge]").evaluate(
        "el => el.clientHeight >= (el.clientWidth < 300 ? 148 : 74)"), "widget-space")
    return form.locator("button[data-send]:visible")


def exercise(ctx, send, target, document, mobile, marker):
    granted = marker != "denied"
    touch = {**UTMS, marker if granted else "gclid": "TEST-PLANNER"}
    start = LOCATION + "?" + urlencode({**touch, "first_name": "Private-Query"})
    html, csp = document
    issues, loaders, widgets, calls, states = [], [], [], [], []
    allow_loader = False

    def intercept(route):
        req = route.request
        try:
            if req.url == start:
                require(req.method == "GET" and req.is_navigation_request(), "planner-get")
                return route.fulfill(body=html, content_type=MIME[".html"], headers={"content-security-policy": csp})
            if req.url == target["script"]:
                require(allow_loader and req.method == "GET" and req.resource_type == "script"
                        and "referer" not in req.headers, "loader")
                loaders.append(True)
                return route.fulfill(content_type=MIME[".js"], body="/* inert */")
            if req.url == CHALLENGE:
                require(req.method == "GET" and req.resource_type == "script", "widget")
                widgets.append(True)
                return route.fulfill(content_type=MIME[".js"], body=WIDGET)
            if req.method == "GET":
                _, file = approved_file(req.url, ORIGIN)
                require(file.suffix != ".html", "unexpected-document")
                return route.fulfill(content_type=MIME[file.suffix], body=file.read_bytes())
            path = urlsplit(req.url).path
            require(req.method == "POST" and req.url == ORIGIN + path and path in (QUOTE, CLAIM), "route")
            headers = {k: v for k, v in req.all_headers().items()
                       if k in ("content-type", "origin", "sec-fetch-site", "referer")}
            require(headers.get("referer") in (None, ORIGIN + "/"), "referrer-privacy")
            require(headers.get("origin") == ORIGIN and headers.get("sec-fetch-site", "same-origin") == "same-origin",
                    "same-origin")
            body = req.post_data_json
            if path == QUOTE:
                require(not calls and body["intakeVersion"] == "2" and body["inquiryType"] == "quote", "v2-quote")
                require(body["source_page"] == PLANNER and body["consent"] is True, "source")
                require(body["quoteRequestIdempotencyKey"] and body["cf-turnstile-response"], "submission")
                check_attribution(body["wave4"], touch, granted)
                require(all(body.get(k) == (PLANNER if granted else None) for k in
                            ("landing_page", "first_landing_page", "submit_landing_page")), "landing-paths")
                require(not set(body).intersection(touch) and "Private-Query" not in json.dumps(body), "privacy")
            else:
                require(granted and calls == [QUOTE], "unexpected-claim")
                require(body == {k: states[0]["reply"][k] for k in ("lead_id", "conversion_permit")}, "claim")
            calls.append(path)
            states.append(send(path, headers, body))
            return route.fulfill(json=states[-1]["reply"], headers={"cache-control": "no-store"})
        except Exception as exc:
            issues.append(str(exc) if type(exc) is AssertionError else "interception")
            return route.abort("blockedbyclient")

    ctx.route("**/*", intercept)
    ctx.route_web_socket("**/*", lambda ws: (issues.append("socket"), ws.close()))
    ctx.on("weberror", lambda _: issues.append("script"))
    ctx.on("requestfailed", lambda _: issues.append("network"))
    ctx.on("console", lambda msg: issues.append("console") if msg.type == "error" else None)
    ctx.add_init_script("(() => {" + ORIGIN_POLICY +
                        "document.addEventListener('securitypolicyviolation', () => window.__policyError = true);})();")
    page = ctx.new_page()

    def press(button):
        button.tap() if mobile else button.click()

    try:
        response = page.goto(start)
        require(response.status == 200 and response.body() == html and
                response.header_values("content-security-policy") == [csp], "document")
        require(not loaders and page.url == LOCATION, "pre-consent")
        check_attribution(page.evaluate("hflaMeasure.snapshot()"), touch, False)
        allow_loader = granted
        press(page.locator("[data-accept]" if granted else "[data-reject]"))
        page.locator("#hfla-choice").wait_for(state="hidden")
        if granted:
            wait_javascript(page, "q => window[q]?.some(c => c[1] === 'page_view')", target["queue"])
        check_attribution(page.evaluate("hflaMeasure.snapshot()"), touch, granted)
        # Exercise the actual delegated listener without asking the OS to open a messaging app.
        count = page.evaluate("""q => {
            const action = document.querySelector('header a[href^="sms:"]');
            action.addEventListener('click', e => e.preventDefault(), {once:true});
            action.querySelector('span').click();
            const events = Array.from(window[q] || []).filter(c => c[1] === 'sms_click');
            if (JSON.stringify(events).includes('sms:') || JSON.stringify(events).includes('3108002860'))
                throw Error('sensitive event');
            return events.length;
        }""", target["queue"])
        require(count == int(granted), "sms-consent")
        button = fill_planner(page, press)
        require(not calls, "premature-post")
        inspect_queue(page, target, touch, granted)
        press(button)
        page.locator("form[data-intake-v2][data-planner] [data-success]").wait_for()
        if granted:
            wait_javascript(page, "q => window[q]?.some(c => c[1] === 'hfla_quote_submit')", target["queue"])
        receipt = states[0]["reply"]
        require(receipt["persisted"] and receipt["conversion_eligible"] == granted, "receipt")
        inspect_queue(page, target, touch, granted, receipt)
        require(not page.evaluate(FINISH, receipt), "client-replay")
        require(not page.evaluate(FINISH, {**receipt, "duplicate": True}), "duplicate")
        page.wait_for_timeout(300)
        inspect_queue(page, target, touch, granted, receipt)
        expected = [QUOTE, CLAIM] if granted else [QUOTE]
        require(calls == expected, "api-order")
        require(page.evaluate("window.__verifiedPaths") ==
                [[path, "same-origin", "strict-origin"] for path in expected], "wire-policy")
        require(states[-1]["replayRejected"] == granted, "server-replay")
        counts = states[-1]["counts"]
        require(counts["issued"] == counts["accepted"] == int(granted), "handoff-count")
        require(page.evaluate("hflaMeasure.diagnostics()") == dict.fromkeys(
            ["acceptance", "eligibility", "permit", "claim", "dispatch"], int(granted)), "handoff-diagnostics")
        require(len(loaders) == int(granted) and len(widgets) == 1, "script-count")
        require(page.url == LOCATION and not page.evaluate("!!window.__policyError"), "location-or-csp")
    finally:
        if issues:
            raise AssertionError(issues[0]) from None


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    target = destination()
    document = documents(target)[PLANNER]
    # A bound, non-listening proxy closes non-intercepted traffic. WebKit
    # cannot fulfill intercepted documents in offline emulation.
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        proxy = {"server": "http://127.0.0.1:" + str(sink.getsockname()[1])}
        for engine, mobile in ((pw.chromium, False), (pw.webkit, True)):
            with engine.launch(proxy=proxy) as browser:
                for marker in ("gclid", "gbraid", "wbraid", "denied"):
                    ctx = browser.new_context(service_workers="block", accept_downloads=False,
                        viewport=dict(width=390, height=844) if mobile else dict(width=1440, height=940),
                        has_touch=mobile, is_mobile=mobile, timezone_id="America/Los_Angeles")
                    ctx.set_default_timeout(10000)
                    try:
                        with handlers() as send:
                            exercise(ctx, send, target, document, mobile, marker)
                        print("PASS", engine.name, marker, flush=True)
                    finally:
                        ctx.close()
    print("PASS local V2, 8 receipts, 8 duplicate retries, 6 accepted claims and queue events, "
          "6 rejected permit replays, 2 denials, zero external delivery")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        # Playwright diagnostics can contain URLs, form fields and permit values.
        label = str(exc) if type(exc) is AssertionError and re.fullmatch("[a-z-]{1,60}", str(exc)) else type(exc).__name__
        trace = exc.__traceback__
        while trace.tb_next and trace.tb_next.tb_frame.f_code.co_filename == __file__:
            trace = trace.tb_next
        sys.exit(f"FAIL local V2 {label} line {trace.tb_lineno}")
