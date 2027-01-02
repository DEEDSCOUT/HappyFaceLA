"""Offline browser regression for the compiled production-mode planner.

Build locally with HFLA_CPF_PRODUCTION_GOOGLE=approved. Then run
python -B tests/api/planner_parent.py [--case mobile]. All loads are local.
The browser sees a no-op loader. Real Pages handlers use a private SQLite pipe.
"""
import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import date, timedelta
import json
import os
from pathlib import Path
import re
from shutil import which
import socket
import subprocess
import sys
from threading import Timer
from urllib.parse import urlencode, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from c9consent.offline import (DENIED, EVENT, FINISH, GRANTED, MIME, ORIGIN, PLANNER, ROOT, SERVICE,
                               approved_file, destination, require, wait_javascript)
from c9consent.production import documents, install_policy

LOCATION = ORIGIN + PLANNER
TOUCH = dict(gclid="TEST-PLANNER", utm_source="Google", utm_medium="cpc", utm_campaign="testparty")
PREFILL = "?service=face-painting&design_style=full-face"
CHECK, QUOTE, CLAIM = "/api/booking-eligibility", "/api/quote-request", "/api/conversion-handoff"
ACCEPTED, STEP, ERROR = "hfla_planner_accepted", "hfla_planner_step", "hfla_planner_error"
REASONS = {"validation", "consent", "past_date", "turnstile", "edge_challenge", "rate_limit", "network",
           "timeout", "server", "invalid_receipt", "eligibility"}
CASES = {
    "mobile": dict(validate=True, count=18),
    "desktop": dict(mobile=False, count=19, prefill=True, entry=SERVICE),
    "denied": dict(granted=False),
    "blocked-getter": dict(granted=False, storage="getter"),
    "blocked-method": dict(granted=False, storage="method"),
    "long-300": dict(duration=300),
    "long-330": dict(duration=330),
    "long-480": dict(duration=480),
    "over-eight": dict(duration="over-8"),
    "undecided": dict(duration="undecided"),
    "unknown-count": dict(count=None, refresh="manual"),
    "unknown-both": dict(count=None, duration="undecided", mobile=False, refresh="manual"),
    "refresh": dict(refresh="reload", prefill=True),
    "board-refresh": dict(refresh="reload", prefill="board"),
    "legacy-hour": dict(refresh="legacy"),
    "refresh-back": dict(refresh="back"),
    "refresh-blocked": dict(refresh="blocked"),
    "refresh-retry": dict(refresh="retry"),
    "refresh-timeout": dict(refresh="timeout"),
    "refresh-cancel": dict(refresh="cancel"),
}
INIT = """
window.__shift = 0;
new PerformanceObserver(list => {
    for (const e of list.getEntries()) if (!e.hadRecentInput) window.__shift += e.value;
}).observe({type:'layout-shift', buffered:true});
document.addEventListener('securitypolicyviolation', () => window.__policyError = true);
"""
BLOCK_STORAGE = """
const blocked = () => {throw new DOMException('Storage blocked', 'SecurityError')};
if (GETTER) {
    for (const name of ['sessionStorage','localStorage']) Object.defineProperty(window,name,{get:blocked});
} else {
    for (const name of ['getItem','setItem','removeItem']) Storage.prototype[name] = blocked;
}
"""
DELAY_RECHECK = """
const realFetch = window.fetch;
window.fetch = (url, init) => {
    if (url !== '/api/booking-eligibility' || window.__release) return realFetch(url, init);
    return new Promise((resolve,reject) => {
        window.__release = () => resolve(Response.json({ok:true,status:'instant-book',availability:{status:'unavailable'}}));
        init.signal.addEventListener('abort', () => {
            window.__aborted = true;
            if (TIMEOUT) reject(init.signal.reason);
        });
    });
};
"""


@contextmanager
def local_handlers(*, workerd=False):
    command = [which("node"), "--permission", "--allow-fs-read=.", "tests/api/planner-parent.mjs", "--pipe"]
    env = {"SystemRoot": os.environ["SystemRoot"]} if sys.platform == "win32" else {}
    if workerd:
        # Miniflare starts its own loopback process. Never inherit provider bindings.
        command = [which("node"), "tests/api/stage-a-workerd.mjs", "--pipe"]
        env.update({k: os.environ[k] for k in ("TEMP", "TMP", "PATH") if k in os.environ})
    with subprocess.Popen(command, cwd=ROOT, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE if workerd else subprocess.DEVNULL, text=True, encoding="utf8") as process:
        def send(path, headers, body, blocked):
            timer = Timer(30 if workerd else 10, process.kill)
            timer.start()
            try:
                process.stdin.write(json.dumps(dict(path=path, headers=headers, body=body, blocked=blocked)) + "\n")
                process.stdin.flush()
                line = process.stdout.readline()
                require(line, "isolated-handler")
                return json.loads(line)
            finally:
                timer.cancel()
        try:
            yield send
        finally:
            process.stdin.close()
            if process.wait(timeout=15 if workerd else 5):
                if workerd:
                    for message in process.stderr:
                        if message.startswith('FAIL isolated workerd check at line ') and message.split()[-1].isdigit():
                            print('workerd assertion line', int(message.split()[-1]), file=sys.stderr)
                raise AssertionError("handler-exit")


def check_touch(snapshot, granted):
    require(snapshot["consent"] == (GRANTED if granted else DENIED), "consent")
    for key in ("first", "latest"):
        require(snapshot[key]["params"] == TOUCH if granted else snapshot[key] is None, "attribution")


def verify_campaign(commands, touch):
    # Permit only the reviewed config mapping. Click IDs and campaign labels
    # remain forbidden everywhere else, including conversion event fields.
    mapping = dict(utm_source="campaign_source", utm_medium="campaign_medium", utm_campaign="campaign_name",
                   utm_id="campaign_id", utm_term="campaign_term", utm_content="campaign_content")
    expected = {field: touch[key] for key, field in mapping.items() if key in touch}
    cfg = commands[5][2]
    require({k: v for k, v in cfg.items() if k.startswith("campaign_")} == expected, "campaign-context")
    remaining = {k: v for k, v in cfg.items() if k not in expected}
    safe = commands[:5] + [commands[5][:2] + [remaining]] + commands[6:]
    require(not any(value in json.dumps(safe, default=str) for value in touch.values()), "private-click-or-label")


def inspect_queue(page, target, granted, mobile, receipt=None, path=PLANNER):
    commands = page.evaluate("q=>Array.from(window[q]||[], c=>Array.from(c))", target["queue"])
    if not granted:
        require(not commands, "denied-signals")
        return []
    require(commands[:4] == [["consent", "default", DENIED], ["set", "ads_data_redaction", True],
                             ["set", "url_passthrough", False], ["consent", "update", GRANTED]], "grant-order")
    require(commands[5][:2] == ["config", target["measurement"]], "destination")
    config = commands[5][2]
    require(config["page_location"] == ORIGIN + path and config["page_referrer"] == config["page_title"] == ""
            and config["send_page_view"] is False, "page-location")
    forbidden = r"fixture|synthetic|testcity|private-query|example\.test|private-note|conversion_permit|gclid|gbraid|wbraid|utm_|[?&#]"
    raw = json.dumps(commands, default=str)
    require(not re.search(forbidden, raw, re.I), "queue-privacy")
    verify_campaign(commands, TOUCH)
    events = []
    for kind, name, params in commands[6:]:
        require(kind == "event" and params["send_to"] == target["measurement"], "event-destination")
        expected = dict(send_to=target["measurement"])
        if "page_location" in params:
            expected["page_location"] = ORIGIN + path
        if name in (STEP, ERROR, ACCEPTED, "hfla_planner_exit"):
            step = params["planner_step"]
            require(type(step) is int and 1 <= step <= 8, "step-range")
            expected.update(planner_step=step, planner_steps=8, click_evidence="google_marker",
                            viewport_group="mobile" if mobile else "desktop")
            if name == ERROR:
                require(params["error_reason"] in REASONS, "unknown-error")
                expected.update(step=step, error_reason=params["error_reason"])
            if name == ACCEPTED:
                require(step == 8, "accepted-step")
        elif name == EVENT:
            require(receipt is not None, "premature-conversion")
            lead = receipt["lead_id"]
            expected.update(lead_id=lead, event_id=lead, transaction_id=lead, click_evidence="google_marker")
        else:
            require(name in ("page_view", "hfla_quote_start"), "unexpected-event")
        require(params == expected, "event-fields")
        events.append((name, params))
    counts = Counter(name for name, _ in events)
    require(counts["page_view"] == 1 and counts[EVENT] == counts[ACCEPTED] == int(receipt is not None),
            "conversion-count")
    return events


def check_display(page):
    planner = page.locator("#hfla-wizard")
    text = planner.inner_text() + "\n" + "\n".join(planner.locator("option").all_text_contents())
    require(not re.search(r"\$|availability\s+hold|artists?\s+needed|"
                          r"\b(?:\d+|one|two|three|four|second|third)\s+artists?\b", text, re.I), "quote-only")
    require(not planner.locator('[href*="checkout"],[id*="reserve"]').count(), "checkout-link")
    require(page.evaluate("document.documentElement.scrollWidth <= innerWidth"), "horizontal-overflow")


def check_receipt(row, count, duration):
    minutes = duration if isinstance(duration, int) else None
    end = f"{9 + minutes//60:02d}:{minutes%60:02d}" if minutes else None
    require(row["duration"] == row["minutes"] == minutes and row["end"] == end, "service-window")
    require(row["source"] == ("customer_selected" if minutes else "manual_review"), "duration-source")
    require(row["children"] == count and row["classification"] == "custom-quote-required", "custom-review")
    if count is None or minutes is None:
        require(row["artists"] is None and row["recommended"] is None, "unknown-capacity")
        if count is None:
            require("child_count_unknown" in row["reasons"], "unknown-count")
        if minutes is None:
            reason = "duration_over_eight_hours" if duration == "over-8" else "duration_unknown"
            require(reason in row["reasons"], "unknown-duration")
    else:
        require(row["artists"] == 1 + (count - 1) // (minutes // 5), "whole-child-capacity")


def walkthrough(ctx, send, target, files, *, read_asset=None, mobile=True, count=10, duration=90, storage=None,
                refresh=None, prefill=False, granted=True, validate=False, entry=PLANNER):
    board = "?" + urlencode({"inspiration_board": "1", "inspirations": "face-painting-004,face-painting-007"})
    clean = LOCATION + (board if prefill == "board" else PREFILL if prefill else "")
    landing = clean if entry == PLANNER else ORIGIN + entry
    start = landing + ("&" if "?" in landing else "?") + urlencode({**TOUCH, "first_name": "Private-Query"})
    calls, keys, saved, issues, shifts = [], [], [], [], []
    loaders, expected_errors = [], []
    allow_loader = False

    def intercept(route):
        req = route.request
        try:
            if req.url == target["script"]:
                require(allow_loader and req.method == "GET" and req.resource_type == "script"
                        and "referer" not in req.headers, "loader")
                loaders.append(True)
                return route.fulfill(content_type="text/javascript", body="/* inert */")
            if req.method == "GET":
                if req.url in (start, clean) and req.is_navigation_request():
                    html, policy = files[urlsplit(req.url).path]
                    return route.fulfill(body=html, content_type=MIME[".html"],
                                         headers={"content-security-policy": policy})
                _, file = approved_file(req.url, ORIGIN)
                require(file.suffix != ".html", "navigation")
                data = read_asset(req.url, file) if read_asset else file.read_bytes()
                return route.fulfill(body=data, content_type=MIME[file.suffix])
            path = urlsplit(req.url).path
            require(req.method == "POST" and req.url == ORIGIN + path and path in (CHECK, QUOTE, CLAIM), "route")
            calls.append(path)
            headers = {k: v for k, v in req.all_headers().items()
                       if k in ("content-type", "origin", "sec-fetch-site", "referer")}
            require(headers.get("referer") in (None, ORIGIN + "/"), "referrer-privacy")
            if path in (QUOTE, CLAIM):
                require(headers.get("origin") == ORIGIN and headers.get("sec-fetch-site", "same-origin") == "same-origin",
                        "same-origin")
            body = req.post_data_json
            recheck = path == CHECK and calls.count(CHECK) == 2
            if path == CHECK:
                require(body["durationMinutes"] == duration and body["kidsCountActual"] == count, "lookup")
                if recheck and refresh == "retry":
                    expected_errors.append((req.url, 503))
                    return route.fulfill(status=503, json={"ok": False})
            if path == QUOTE:
                check_touch(body["wave4"], granted)
                require(body["source_page"] == PLANNER and body["consentAcknowledgement"] is True, "quote-source")
                if granted:
                    require(all(body.get(k) == entry for k in ("landing_page", "first_landing_page",
                                                              "submit_landing_page")), "landing-paths")
                require(not (set(body) & TOUCH.keys()) and "Private-Query" not in json.dumps(body), "quote-attribution")
                require(body["selectedDurationMinutes"] == (duration if isinstance(duration, int) else None),
                        "quote-duration")
                if isinstance(duration, str):
                    require(body["durationChoice"] == duration, "duration-choice")
                if prefill:
                    require(body["service"] == "face-painting" and body["designStyle"] == "standard-party",
                            "prefill-override")
                keys.append(body["quoteRequestIdempotencyKey"])
                if validate and len(keys) <= 2:
                    status = 403 if len(keys) == 1 else 503
                    expected_errors.append((req.url, status))
                    if status == 403:
                        return route.fulfill(status=status, content_type="text/html", body="<p>Fixture check</p>",
                                             headers={"cf-mitigated": "challenge"})
                    return route.fulfill(status=status, json={"ok": False})
            if path == CLAIM:
                require(granted and len(saved) == 1 and calls.count(CLAIM) == 1, "unexpected-handoff")
                require(body == {k: saved[0]["reply"][k] for k in ("lead_id", "conversion_permit")}, "handoff-body")
            response = send(path, headers, body, recheck and refresh == "blocked")
            if path == QUOTE:
                saved.append(response)
            return route.fulfill(json=response["reply"])
        except Exception as exc:
            issues.append(str(exc) if type(exc) is AssertionError else "request")
            return route.abort("blockedbyclient")

    def console(message):
        if message.type != "error":
            return
        for item in expected_errors:
            url, status = item
            if message.location["url"] == url and message.text.startswith("Failed to load resource:") and (
                    f"status of {status}" in message.text):
                expected_errors.remove(item)
                return
        issues.append("console")

    ctx.route("**/*", intercept)
    install_policy(ctx)
    ctx.route_web_socket("**/*", lambda socket: (issues.append("socket"), socket.close()))
    ctx.on("weberror", lambda _: issues.append("script"))
    ctx.on("requestfailed", lambda _: issues.append("network"))
    ctx.on("console", console)
    ctx.add_init_script(INIT)
    if storage:
        ctx.add_init_script(BLOCK_STORAGE.replace("GETTER", json.dumps(storage == "getter")))
    page = ctx.new_page()
    q = page.locator

    def press(selector):
        button = q(selector)
        button.tap() if mobile else button.click()

    def step(n):
        q(f'.wizard-step.active[data-wizard-step="{n}"]').wait_for()
        check_display(page)

    def choose(field, value):
        press(f'#hfla-wizard label:has(input[name="{field}"][value="{value}"])')

    def advance(n):
        press("#btn-next")
        step(n)

    def observe():
        require(not issues, issues[0] if issues else "browser")
        require(page.url == clean and not page.evaluate("!!window.__policyError"), "location-or-csp")
        shifts.append(page.evaluate("window.__shift"))
        require(max(shifts) < 0.05, "layout-shift")
        check_touch(page.evaluate("hflaMeasure.snapshot()"), granted)

    def reload():
        observe()
        inspect_queue(page, target, granted, mobile)
        page.reload()
        page.wait_for_timeout(600)
        observe()
        if prefill and mobile:
            require(shifts[-1] < 0.01, "gallery-reload-shift")
            require(q("#lookbook-prefill-banner").is_visible(), "restored-inspiration")
            if prefill == "board":
                require(q("#lookbook-prefill-banner img").count() == 2, "restored-board")

    try:
        page.goto(start)
        page.wait_for_timeout(600)
        require(not loaders and page.url == landing, "pre-grant")
        check_touch(page.evaluate("hflaMeasure.snapshot()"), False)
        allow_loader = granted
        # An attempted grant that cannot be persisted must stay denied.
        press("[data-accept]" if granted or storage == "method" else "[data-reject]")
        q("#hfla-choice").wait_for(state="hidden")
        if granted:
            wait_javascript(page, "q=>window[q]?.some(c=>c[1]==='page_view')", target["queue"])
        require(len(loaders) == int(granted), "loader-count")
        if entry != PLANNER:
            inspect_queue(page, target, granted, mobile, path=entry)
            check_touch(page.evaluate("hflaMeasure.snapshot()"), granted)
            require(not page.evaluate("!!window.__policyError"), "landing-csp")
            page.goto(clean)
            page.wait_for_timeout(600)
        step(1)
        observe()
        require(q("#wizard-storage-notice").is_visible() == bool(storage), "storage-notice")
        if validate:
            press("#btn-next")
            step(1)
        choose("eventType", "birthday-party")
        advance(2)
        if validate:
            press("#btn-next")
            step(2)
            require(q("#step2-options input:focus").count() == 1, "services-focus")
        if prefill:
            require(q('#step2-options [value="face-painting"]').is_checked(), "service-prefill")
        else:
            choose("services", "face-painting")
        choose("services", "face-gems")
        advance(3)
        bucket = "not-sure" if count is None else "1-10" if count <= 10 else "11-18" if count <= 18 else "19-25"
        choose("kidsCountBucket", bucket)
        if validate:
            q("#field-kidsExact").fill("0")
            press("#btn-next")
            step(3)
        if count is not None:
            q("#field-kidsExact").fill(str(count))
        advance(4)
        if prefill:
            require(q('#step4-options [value="full-face"]').is_checked(), "design-prefill")
        choose("designStyle", "standard-party")
        advance(5)
        options = q('#step5-options input[name="selectedDuration"]').evaluate_all("els=>els.map(el=>el.value)")
        require(sorted(int(v) for v in options if v.isdigit()) == list(range(90, 300, 30)), "short-options")
        if count is None:
            require(not q("#step5-options input:checked").count(), "no-assumed-window")
        long = duration == "over-8" or (isinstance(duration, int) and duration >= 300)
        choice = "long" if long else str(duration)
        choose("selectedDuration", choice)
        if long:
            press("#btn-next")
            step(5)
            require(q("#field-longDuration:focus").count() == 1, "long-validation")
            options = q("#field-longDuration option").evaluate_all("els=>els.map(el=>el.value).filter(Boolean)")
            require(options == [str(n) for n in range(300, 481, 30)] + ["over-8"], "long-options")
            q("#field-longDuration").select_option(str(duration))
        advance(6)
        if long or duration == "undecided":
            press("#btn-back")
            step(5)
            require(q("#step5-options input:checked").input_value() == choice, "duration-back")
            if long:
                require(q("#field-longDuration").input_value() == str(duration), "long-back")
            advance(6)
        q("#field-eventTimePreset").select_option("09:00")
        q("#field-eventCity").fill("TestCity")
        q("#field-specialRequests").fill("Private-Note-Text")
        q("#field-travelBand").select_option("0" if mobile else "30")
        if validate:
            q("#field-eventDate").fill(str(date.today() - timedelta(days=2)))
            press("#btn-next")
            step(6)
            require(not calls, "past-date")
        q("#field-eventDate").fill(str(date.today() + timedelta(days=45)))
        advance(7)
        summary = q("#rec-custom-summary-rows")
        initial = summary.inner_text()
        require("TestCity" in initial, "location-summary")
        if count is None:
            require("Not sure yet" in initial, "unknown-count-summary")
        if isinstance(duration, str):
            label = "More than 8 hours" if duration == "over-8" else "Help me choose"
            require(label in initial, "unknown-duration-summary")
        else:
            require(f"{duration / 60:g} hours" in initial, "duration-summary")
        lookups = int(count is not None and isinstance(duration, int))
        require(calls == [CHECK] * lookups, "initial-lookup-count")

        cta = ".wizard-step7-cta:visible"
        if refresh:
            if refresh in ("timeout", "cancel"):
                page.add_init_script(DELAY_RECHECK.replace("TIMEOUT", json.dumps(refresh == "timeout")))
            if refresh == "back":
                press(cta)
                step(8)
                reload()
                step(8)
                require(calls == [CHECK], "contact-replay")
                press("#btn-step8-back")
            elif refresh == "legacy":
                # Existing tabs may contain the previous one-hour option.
                page.evaluate("""() => {
                    const key = 'hflaWizardProgressV1', draft = JSON.parse(sessionStorage.getItem(key));
                    draft.answers.selectedDurationOption = 60;
                    sessionStorage.setItem(key, JSON.stringify(draft));
                }""")
                reload()
                step(5)
                require(calls == [CHECK] and not q("#step5-options input:checked").count(), "legacy-selection")
                choose("selectedDuration", "90")
                advance(6)
                advance(7)
            else:
                reload()
            step(7)
            if refresh == "cancel":
                require(q("#rec-refresh").is_visible() and q(cta).is_disabled(), "pending-cta")
                press("#btn-edit-answers")
                page.evaluate("window.__release()")
                step(6)
                require(page.evaluate("window.__aborted === true"), "edit-cancellation")
                advance(7)
            if refresh in ("timeout", "retry"):
                q("#btn-recheck").wait_for(timeout=12000)
                if refresh == "timeout":
                    require(page.evaluate("window.__aborted === true"), "timeout")
                press("#btn-recheck")
            if refresh == "blocked":
                page.get_by_text("Requested time unavailable", exact=True).first.wait_for()
                require(not q("#btn-recheck").is_visible(), "blocked-retry")
                press("#btn-edit-answers")
                step(6)
                q("#field-eventDate").fill(str(date.today() + timedelta(days=46)))
                advance(7)
            q("#rec-refresh").wait_for(state="hidden")
            if refresh != "blocked":
                require(summary.inner_text() == initial, "summary-restored")
            else:
                require("Requested time unavailable" not in q("#rec-custom").inner_text(), "stale-availability")
            lookups *= 3 if refresh in ("blocked", "retry") else 2
            require(calls == [CHECK] * lookups and not saved, "summary-only-reload")
        check_display(page)
        press(cta)
        step(8)
        q("#field-firstName").fill("Synthetic")
        q("#field-lastName").fill("Fixture")
        q("#field-contact-method").select_option("text")
        require(q("#field-phone").evaluate("n => n.required && n.validity.valueMissing"), "text-phone-required")
        q("#field-contact-method").select_option("email")
        require(q("#field-phone").evaluate("n => !n.required && n.validity.valid"), "email-phone-optional")
        q("#field-email").fill("fixture@example.test")
        if validate:
            press("#btn-submit-quote")
            q("#step8-error").wait_for()
            require(not keys, "missing-contact-consent")
        q("#field-consent5").check()
        if validate:
            q("#field-email").fill("invalid")
            press("#btn-submit-quote")
            step(8)
            require(not keys, "invalid-email")
            q("#field-email").fill("fixture@example.test")
            for attempt in (1, 2):
                press("#btn-submit-quote")
                q("#step8-error").wait_for()
                step(8)
                require(q("#step8-fallback-cta").is_visible() and q("#btn-submit-quote").is_enabled()
                        and "Retry" in q("#btn-submit-quote").inner_text(), "actionable-retry")
                if attempt == 1:
                    require("verify" in q("#step8-error").inner_text().lower(), "challenge-feedback")
                require(len(keys) == attempt and not saved and CLAIM not in calls, "failed-attempt")
                inspect_queue(page, target, granted, mobile)
        press("#btn-submit-quote")
        q("#wizard-confirm-reference").wait_for()
        if granted:
            wait_javascript(page, "q=>window[q].some(c=>c[1]==='hfla_quote_submit')", target["queue"])
        page.wait_for_timeout(600)
        observe()
        check_display(page)
        require(len(saved) == 1 and len(set(keys)) == 1 and keys[0], "single-receipt")
        receipt = saved[0]["reply"]
        require(receipt["received"] and receipt["persisted"] and receipt["duplicate"] is False
                and receipt["conversion_eligible"] == granted, "receipt")
        check_receipt(saved[0]["audit"], count, duration)
        require(not page.evaluate(FINISH, receipt), "replay")
        events = inspect_queue(page, target, granted, mobile, receipt)
        if granted and not refresh:
            require([p["planner_step"] for name, p in events if name == STEP] ==
                    ([1, 2, 3, 4, 5, 6, 5, 6, 7, 8] if long or duration == "undecided" else list(range(1, 9))),
                    "planner-steps")
            require(sum(name == "hfla_quote_start" for name, _ in events) == 1, "start-count")
        if validate:
            errors = [(p["planner_step"], p["error_reason"]) for name, p in events if name == ERROR]
            require(errors == [(1, "validation"), (2, "validation"), (3, "validation"), (6, "past_date"), (8, "consent"),
                               (8, "validation"), (8, "edge_challenge"), (8, "server")], "error-reasons")
            page.reload()
            step(1)
            wait_javascript(page, "q=>window[q]?.some(c=>c[1]==='page_view')", target["queue"])
            require(not page.evaluate(FINISH, receipt), "refresh-replay")
            inspect_queue(page, target, granted, mobile)
            observe()
        require(calls == [CHECK] * lookups + [QUOTE] * (3 if validate else 1) + [CLAIM] * int(granted), "api-order")
        require(len(loaders) == int(granted) * (1 + int(entry != PLANNER) + int(bool(refresh)) + int(validate)),
                "loader-total")
        return max(shifts)
    except Exception:
        if issues:
            raise AssertionError(issues[0]) from None
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--case", choices=CASES, action="append")
    args = parser.parse_args()
    target = destination()
    files = documents(target)
    from playwright.sync_api import sync_playwright
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        flags = ["--disable-background-networking", "--disable-component-update", "--disable-sync",
                 "--disable-extensions", "--no-pings", "--disable-quic", "--host-resolver-rules=MAP * ~NOTFOUND",
                 "--proxy-server=http://127.0.0.1:" + str(sink.getsockname()[1]), "--proxy-bypass-list=<-loopback>"]
        channel = None if Path(pw.chromium.executable_path).exists() else "msedge"
        browser = pw.chromium.launch(channel=channel, args=flags)
        try:
            for key in args.case or CASES:
                options = CASES[key]
                mobile = options.get("mobile", True)
                viewport = dict(width=390, height=844) if mobile else dict(width=1440, height=940)
                ctx = browser.new_context(offline=True, service_workers="block", accept_downloads=False,
                                          viewport=viewport, has_touch=mobile, is_mobile=mobile,
                                          timezone_id="America/Los_Angeles")
                ctx.set_default_timeout(6000)
                try:
                    with local_handlers() as send:
                        shift = walkthrough(ctx, send, target, files, **options)
                    print(f"PASS {key} CLS {shift:.4f}", flush=True)
                except Exception as exc:
                    # Playwright diagnostics can contain complete URLs and form fields.
                    code = str(exc) if type(exc) is AssertionError else type(exc).__name__
                    if not re.fullmatch("[a-zA-Z-]+", code):
                        code = "assertion"
                    trace = exc.__traceback__
                    while trace.tb_next and trace.tb_next.tb_frame.f_code.co_filename == __file__:
                        trace = trace.tb_next
                    raise SystemExit(f"FAIL {key} {code} line {trace.tb_lineno}") from None
                finally:
                    ctx.close()
        finally:
            browser.close()


if __name__ == "__main__":
    main()
