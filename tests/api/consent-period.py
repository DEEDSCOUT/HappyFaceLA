"""Offline consent changes on the compiled V2 forms with an inert provider.

Use the production-mode build settings from v2-conversion.py and run
python -B tests/api/consent-period.py. All responses come from this process.
"""
from datetime import date, timedelta
from importlib import import_module
import json
import socket
import sys
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

from planner_parent import CLAIM, EVENT, MIME, ORIGIN, PLANNER, QUOTE, ROOT, approved_file, destination, require
from c9consent.offline import DENIED, GRANTED
from c9consent import production
from cpf.hosted import RECEIPT, offline_policy

v2 = import_module("v2-conversion")
LEAD = "/api/lead"
CONTACT = "/contact/"


def prepare(page, mode):
    if mode == "planner":
        return v2.fill_planner(page, lambda el: el.click())
    if mode == "quick":
        page.locator(".v2-quick summary").click()
    form = page.locator("form[data-intake-v2]:not([data-planner])")
    form.locator("[name=eventType]").select_option("birthday-party")
    form.locator("[name=services][value=face-painting]").check()
    form.locator("[name=startTime]").select_option("09:00")
    form.locator("[name=endTime]").select_option("11:00")
    for key, value in dict(eventDate=str(date.today() + timedelta(days=45)), city="TestCity", zip="90001",
                           children="40", firstName="Synthetic", lastName="Fixture", email="fixture@example.test").items():
        form.locator(f"[name={key}]").fill(value)
    form.locator("[name=coverageChoice][value=recommended]").check()
    form.locator("[name=consent]").check()
    return form.locator("[data-send]")


def exercise(ctx, target, mode, phase):
    path = CONTACT if mode == "contact" else PLANNER
    route = QUOTE if mode == "planner" else LEAD
    entry = ORIGIN + path + "?gclid=TEST-EARLIER&utm_campaign=Spring"
    html = (ROOT / "dist" / path.strip("/") / "index.html").read_bytes()
    require(b'data-cpf-mode="production"' in html and b"data-intake-v2" in html, "build")
    errors, requests, loaders, payloads, waiting = [], [], [], [], []
    claim = dict(ok=True, accepted=True, lead_id=RECEIPT["lead_id"], conversion_stage="web-lead-received")

    def intercept(handle):
        req = handle.request
        try:
            if req.url == entry and req.method == "GET":
                return handle.fulfill(body=html, content_type=MIME[".html"],
                                      headers={"content-security-policy": offline_policy(path)})
            if req.url == target["script"] and req.method == "GET":
                require("referer" not in req.headers and req.resource_type == "script", "loader")
                loaders.append(True)
                return handle.fulfill(content_type=MIME[".js"], body="/* inert */")
            if req.url == v2.CHALLENGE and req.method == "GET":
                return handle.fulfill(content_type=MIME[".js"], body=v2.WIDGET)
            if req.method == "GET":
                _, asset = approved_file(req.url, ORIGIN)
                require(asset.suffix != ".html", "document")
                return handle.fulfill(content_type=MIME[asset.suffix], body=asset.read_bytes())
            endpoint = urlsplit(req.url).path
            require(req.method == "POST" and endpoint in (route, CLAIM) and req.url == ORIGIN + endpoint, "api")
            requests.append(endpoint)
            if endpoint == CLAIM:
                require(req.post_data_json == {k: RECEIPT[k] for k in ("lead_id", "conversion_permit")}, "claim")
                return handle.fulfill(json=claim)
            payloads.append(req.post_data_json)
            if phase == "late":
                waiting.append(handle)
                return
            return handle.fulfill(json=RECEIPT)
        except Exception:
            errors.append("request")
            return handle.abort()

    ctx.route("**/*", intercept)
    production.install_policy(ctx)
    ctx.route_web_socket("**/*", lambda ws: (errors.append("socket"), ws.close()))
    ctx.on("weberror", lambda _: errors.append("script"))
    ctx.on("console", lambda msg: errors.append("console") if msg.type == "error" else None)
    ctx.add_init_script("document.addEventListener('securitypolicyviolation', () => window.__policyError = true)")
    page = ctx.new_page()
    page.goto(entry)
    require(page.url == ORIGIN + path and not loaders, "preference")
    page.locator("[data-accept]").click()
    v2.wait_javascript(page, "q => window[q]?.some(c => c[1] === 'page_view')", target["queue"])
    page.evaluate("q => { window.oldQueue = window[q]; window.oldFetch = fetch; }", target["queue"])
    submit = prepare(page, mode)
    if phase == "late":
        with page.expect_request(ORIGIN + route):
            submit.click()
    page.locator("#hfla-manage").click()
    if phase == "partial":
        page.locator("#hfla-choice details summary").click()
        page.locator("[name=ad_personalization]").uncheck()
        page.locator("[data-save]").click()
    else:
        page.locator("[data-reject]").click()
        require(page.evaluate("hflaMeasure.snapshot().consent") == DENIED, "withdrawal")
        page.locator("#hfla-manage").click()
        if phase == "gpc":
            page.evaluate("Object.defineProperty(navigator,'globalPrivacyControl',{value:true})")
        page.locator("[data-accept]").click()
    if phase == "late":
        require(len(waiting) == 1, "pending")
        waiting.pop().fulfill(json=RECEIPT)
    else:
        submit.click()
    page.locator("[data-success]:visible").wait_for()
    require(len(payloads) == 1 and payloads[0]["consent"] is True, "intake")
    if phase != "late":
        wave = payloads[0]["wave4"]
        expected = DENIED if phase == "gpc" else GRANTED
        if phase == "partial":
            expected = {**GRANTED, "ad_personalization": "denied"}
        require(wave["consent"] == expected and wave["latest"] is wave["first"] is None, "fresh")
        require("TEST-EARLIER" not in json.dumps(payloads) and "Spring" not in json.dumps(payloads), "old-touch")
    eligible = phase not in ("late", "gpc")
    if eligible and len(loaders) > 1:
        v2.wait_javascript(page, "() => hflaMeasure.diagnostics().dispatch === 1")
    page.wait_for_timeout(250)
    require(requests == ([route, CLAIM] if eligible else [route]), "fresh-claim")
    require(not page.evaluate(v2.FINISH, RECEIPT), "stale-replay")
    require(requests == ([route, CLAIM] if eligible else [route]), "replay-request")
    require(page.evaluate("url => oldFetch(url).then(r => r.status)", target["collector"] +
                          "/g/collect?tid=" + target["measurement"]) == 403, "stale-collector")
    commands = page.evaluate("""q => [window,...Array.from(window.frames)].flatMap(w =>
        Array.from(w[q] || [], c => Array.from(c)))""", target["queue"])
    require(page.evaluate("Array.from(oldQueue, c => Array.from(c))") == [["consent", "update", DENIED]],
            "old-queue")
    require(not any(c[1] == "hfla_planner_accepted" for c in commands if phase == "late"), "late-planner")
    quotes = [c for c in commands if c[1] == EVENT]
    require(len(quotes) == int(eligible), "quote-count")
    conversions = [c for c in commands if c[1] == "conversion"]
    require(conversions == [production.ads_conversion(RECEIPT["lead_id"])] * int(eligible), "ads-count")
    require(all("user_data" not in c[2] for c in commands if len(c) == 3 and isinstance(c[2], dict)
                and c[1] != "conversion"), "ads-data-scope")
    if eligible:
        require([c for c in commands if c[:2] == ["config", production.ADS]]
                == [production.ads_config(path, phase != "partial")], "ads-config")
        require(quotes[0][2]["click_evidence"] == "unknown", "direct")
        require(all(quotes[0][2][key] == RECEIPT["lead_id"] for key in ("lead_id", "event_id", "transaction_id")),
                "identity")
        require(["consent", "default", DENIED] in commands, "defaults")
    require("TEST-EARLIER" not in json.dumps(commands, default=str) and
            "Spring" not in json.dumps(commands, default=str), "retired-identity")
    require(len(loaders) == (1 if phase == "gpc" else 2), "loader-count")
    require(not errors and not page.evaluate("!!window.__policyError"), "boundary")
    require(page.url == ORIGIN + path, "unexpected-navigation")


def main():
    target = destination()
    failures = 0
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        proxy = "http://127.0.0.1:" + str(sink.getsockname()[1])
        for engine in (pw.chromium, pw.webkit):
            with engine.launch(proxy={"server": proxy}) as browser:
                for mode, phase in (("quick", "renew"), ("planner", "renew"), ("contact", "renew"),
                                    ("quick", "partial"), ("planner", "late"), ("contact", "gpc")):
                    ctx = browser.new_context(service_workers="block", accept_downloads=False,
                                              viewport={"width": 1440, "height": 960})
                    ctx.set_default_timeout(6000)
                    try:
                        exercise(ctx, target, mode, phase)
                        print("PASS", engine.name, mode, phase, flush=True)
                    except Exception as exc:
                        failures += 1
                        trace = exc.__traceback__
                        assert trace
                        while trace.tb_next and trace.tb_next.tb_frame.f_code.co_filename == __file__:
                            trace = trace.tb_next
                        reason = str(exc) if type(exc) is AssertionError else type(exc).__name__
                        print("FAIL", engine.name, mode, phase, reason, trace.tb_lineno, flush=True)
                    finally:
                        ctx.close()
    return int(failures > 0)


if __name__ == "__main__":
    sys.exit(main())
