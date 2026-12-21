"""After npm run build run python -B tests/wave4-browser-compiled.py.

Simulate the allowlisted origin entirely offline with compiled files and
in-memory receipts. No browser or test process contacts a deployed website.
"""
from base64 import b64encode
from datetime import date, timedelta
from hashlib import sha256
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parents[1] / "dist"
HTML = (DIST / "plan-my-party" / "index.html").read_text(encoding="utf8")
STAGING = 'data-cpf-mode="capture"' in HTML
ORIGIN = "https://acedefab.hfla-staging-preview.pages.dev" if STAGING else "https://happyfacesla.com"
HEADERS = (DIST / "_headers").read_text(encoding="utf8").splitlines() if STAGING else []
PLANNER = "/plan-my-party/"
ID = "lead_" + "a" * 28
RECEIPT = dict(ok=True, received=True, persisted=True, duplicate=False, leadId=ID, website_lead_id=ID,
               lead_id=ID, conversion_eligible=True, conversion_permit="fadaface-cafe-4ddd-8eee-eeeeeeeeeeee")
HOST = """
window.signals = []; window.violations = []; window.shift = 0;
document.addEventListener('securitypolicyviolation', e => violations.push(e.violatedDirective));
new PerformanceObserver(list => {
  for (const e of list.getEntries()) if (!e.hadRecentInput) window.shift += e.value;
}).observe({type:'layout-shift', buffered:true});
"""
if STAGING:
    HOST += """
window.captured = [];
Object.defineProperty(window,'hflaGoogleCapture',{value:Object.freeze((...command)=>{
  captured.push(command);
  const [kind,key,detail] = command;
  if(kind==='consent' && key==='default') signals.push({policy:{defaults:detail}});
  if(kind==='event') signals.push({name:key,...detail});
  if(kind==='consent' && key==='update' && detail.analytics_storage==='denied') signals.push({stopped:true});
  return true;
})});
"""
else:
    HOST += """
Object.defineProperty(window,'hflaMeasurementTransport',{value:Object.freeze({
  version:1,
  configure(policy){signals.push({policy});return true;},
  send(event){signals.push(event);return true;},
  stop(){signals.push({stopped:true});}
})});
"""


def policy(html):
    # Test-only CSP. Hash the actual built inline scripts. No eval or remote scripts.
    scripts = re.findall(r"<script\b[^>]*>(.*?)</script>", html, re.S)
    hashes = " ".join("'sha256-" + b64encode(sha256(s.encode()).digest()).decode() + "'" for s in scripts if s)
    return ("default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'self'; "
            "img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' " + hashes)


def exercise(browser, width, height):
    context = browser.new_context(offline=True, service_workers="block", accept_downloads=False,
                                  viewport=dict(width=width, height=height), has_touch=width < 768, is_mobile=width < 768)
    context.set_default_timeout(5000)
    calls, errors, submissions = [], [], []

    def intercept(route):
        req = route.request
        url = urlsplit(req.url)
        if url.scheme != "https" or url.netloc != urlsplit(ORIGIN).netloc:
            errors.append("external request")
            return route.abort()
        if req.method == "GET":
            file = (DIST / url.path.lstrip("/")).resolve()
            if file.is_dir():
                file /= "index.html"
            if file.is_relative_to(DIST) and file.is_file():
                headers = {}
                if file.suffix == ".html":
                    if STAGING:
                        row = HEADERS[HEADERS.index(url.path) + 1].strip()
                        assert row.startswith("Content-Security-Policy: ")
                        headers["Content-Security-Policy"] = row.split(": ", 1)[1]
                    else:
                        headers["Content-Security-Policy"] = policy(file.read_text(encoding="utf8"))
                return route.fulfill(path=file, headers=headers)
        if req.method == "POST":
            calls.append(url.path)
            if url.path == "/api/booking-eligibility":
                return route.fulfill(json=dict(ok=True, status="instant-book", availability={"canEstimate": True},
                                               pricing={"eventTotalCents": 27500}))
            if url.path == "/api/quote-request":
                submissions.append(req.post_data_json)
                if len(submissions) == 1:
                    return route.fulfill(status=503, json={"ok": False})
                return route.fulfill(json=RECEIPT)
            if url.path == "/api/conversion-handoff":
                if req.post_data_json != dict(lead_id=ID, conversion_permit=RECEIPT["conversion_permit"]):
                    errors.append("invalid handoff")
                return route.fulfill(json=dict(ok=True, accepted=True, lead_id=ID, conversion_stage="web-lead-received"))
        errors.append("unexpected resource " + url.path)
        return route.abort()

    context.route("**/*", intercept)
    context.route_web_socket("**/*", lambda s: s.close())
    page = context.new_page()
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.add_init_script(HOST)
    page.goto(ORIGIN + "/face-painting-los-angeles/?gclid=TEST-GCLID&utm_source=google")
    assert not page.evaluate("signals.length || violations.length || localStorage.length")
    assert "gclid" not in page.url and not page.evaluate("names => names.some(name => !!window[name])", ["g"+"tag", "clarity", "data"+"Layer"])
    page.locator("[data-accept]").click()
    assert page.evaluate("signals[0].policy.defaults.analytics_storage === 'denied' && signals[1].name === 'page_view'")
    page.goto(ORIGIN + PLANNER + "?service=face-painting")
    assert page.locator('#step2-options [value="face-painting"]').is_checked()
    page.wait_for_timeout(550)
    initial_shift = page.evaluate("shift")
    assert initial_shift == 0, initial_shift
    page.locator("#btn-next").click()
    page.locator("#wizard-validation-error").wait_for()
    for number, field, value in [
        (1, "eventType", "birthday-party"), (2, "services", "face-painting"), (3, "kidsCountBucket", "1-10"),
        (4, "designStyle", "standard-party"), (5, "selectedDuration", "120"),
    ]:
        assert page.locator("#wizard-progress-bar").get_attribute("aria-valuenow") == str(number)
        if number != 2:
            page.locator(f'label:has(input[name="{field}"][value="{value}"])').click()
        if number == 3:
            page.locator("#field-kidsExact").fill("8")
        page.locator("#btn-next").click()
    page.locator("#field-eventDate").fill(str(date.today() + timedelta(days=45)))
    page.locator("#field-eventTimePreset").select_option("14:00")
    page.locator("#field-eventCity").fill("TestCity")
    page.locator("#field-travelBand").select_option("0")
    page.locator("#btn-next").click()
    page.locator(".wizard-step7-cta:visible").click()
    page.locator("#field-firstName").fill("Synthetic")
    page.locator("#field-lastName").fill("Fixture")
    page.locator("#field-email").fill("fixture@example.test")
    page.locator("#field-contact-method").select_option("email")
    page.locator("#btn-submit-quote").click()
    assert not submissions and page.locator("#step8-error").is_visible()
    page.locator("#field-consent5").check()
    page.locator("#btn-submit-quote").click()
    page.locator("#step8-fallback-cta").wait_for()
    assert not page.evaluate("signals.some(s=>s.lead_id)")
    page.locator("#btn-submit-quote").click()
    page.locator("#wizard-confirm-reference").wait_for()
    page.wait_for_function("signals.some(s=>s.name==='hfla_quote_submit')")
    assert len(submissions) == 2 and submissions[0]["quoteRequestIdempotencyKey"] == submissions[1]["quoteRequestIdempotencyKey"]
    assert submissions[1]["wave4"]["latest"]["params"]["gclid"] == "TEST-GCLID"
    assert not page.evaluate("r=>hflaMeasure.finish('PLAN_MY_PARTY',r,'hfla_quote_submit')", RECEIPT)
    signals = page.evaluate("signals")
    assert [s["planner_step"] for s in signals if s.get("name") == "hfla_planner_step"] == list(range(1, 9))
    assert sum(s.get("lead_id") == ID for s in signals) == 1
    assert not re.search("Fixture|Synthetic|TestCity|TEST-GCLID|example.invalid", json.dumps(signals), re.I)
    assert calls == ["/api/booking-eligibility", "/api/quote-request", "/api/quote-request", "/api/conversion-handoff"]
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if STAGING:
        captured = page.evaluate("JSON.parse(JSON.stringify(captured))")
        assert captured[0][:2] == ["consent", "default"] and list(captured[0][2].values()) == ["denied"] * 4
        assert captured[1:3] == [["set", "ads_data_redaction", True], ["set", "url_passthrough", False]]
        assert captured[3][:2] == ["consent", "update"] and list(captured[3][2].values()) == ["granted"] * 4
        assert captured[5][:2] == ["config", "G-7NH6RY78TK"]
        assert captured[5][2]["send_page_view"] is False
        assert sum(cmd[:2] == ["event", "hfla_quote_submit"] for cmd in captured) == 1
        assert not re.search("Fixture|Synthetic|TestCity|TEST-GCLID|example.test|conversion_permit", json.dumps(captured), re.I)
        assert not page.evaluate("violations")
        page.reload()
        assert not page.evaluate("r=>hflaMeasure.finish('PLAN_MY_PARTY',r,'hfla_quote_submit')", RECEIPT)
        assert calls.count("/api/conversion-handoff") == 1 and not page.evaluate("signals.some(s=>s.lead_id)")
    page.locator("#hfla-manage").click()
    page.locator("[data-reject]").click()
    assert page.evaluate("signals.at(-1).stopped && !hflaMeasure.event('phone_click') && !hflaMeasure.snapshot().first")
    if STAGING:
        assert page.evaluate("captured.at(-1).slice(0,2).join() === 'consent,update' && Object.values(captured.at(-1)[2]).every(v=>v==='denied')")
        page.reload()
        assert not page.evaluate("captured.length || hflaMeasure.event('phone_click')")
        page.locator("#hfla-manage").click()
        page.locator("[data-accept]").click()
        page.add_init_script("Object.defineProperty(navigator,'globalPrivacyControl',{value:true})")
        page.goto(ORIGIN + PLANNER + "?gclid=TEST-GPC")
        assert page.locator("#hfla-gpc").is_visible() and page.locator("[data-accept]").is_disabled()
        assert not page.evaluate("captured.length || hflaMeasure.snapshot().first || hflaMeasure.event('phone_click')")
        page.locator("[data-reject]").click()
        assert not page.evaluate("captured.length || localStorage.getItem('hfla_evidence_v4')")
    assert not page.evaluate("violations") and not errors, errors
    print(f"PASS {width}x{height} planner 8/8, service-prefill CLS {initial_shift:.4f}, 503 then retry, one handoff, withdrawal, CSP violations 0")
    context.close()


with sync_playwright() as pw:
    chrome = pw.chromium.launch(channel="msedge" if sys.platform == "win32" else None, args=[
        "--disable-background-networking", "--no-pings", "--host-resolver-rules=MAP * ~NOTFOUND"])
    for size in [(390, 844), (360, 800), (1300, 900)]:
        exercise(chrome, *size)
    chrome.close()
