"""Run python -B tests/c9consent/option_a.py against a local production-mode V2 build.

Build with HFLA_INTAKE_V2_ENABLED=true, HFLA_CPF_PRODUCTION_GOOGLE=approved,
PUBLIC_TURNSTILE_SITE_KEY=test-qualification and no local demo. All responses,
including the policy, challenge, quote, handoff and inert loader, are local.
This checks the site's queue boundary only. No provider receives a request.
"""
from datetime import date, timedelta
from hashlib import sha256
import json
import re
import socket
import sys
from time import monotonic
from urllib.parse import unquote

from playwright.sync_api import sync_playwright

from offline import (DENIED, GRANTED, ID, MIME, ORIGIN, PLANNER, RECEIPT, approved_file,
                     destination, offline_policy, require, wait_javascript)

LOCATION = ORIGIN + PLANNER
CLICK = "TEST-OPTION-A-123"
ENTRY = LOCATION + "?gclid=" + CLICK
POLICY = ORIGIN + "/api/measurement-policy"
QUOTE = ORIGIN + "/api/quote-request"
CLAIM = ORIGIN + "/api/conversion-handoff"
WIDGET = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
AD_ID = "AW-18170675198"
AD_ACTION = AD_ID + "/mVU0CNSwhewcEP7_udhD"
EMAIL = "OptionA.Fixture@EXAMPLE.TEST"
PHONE = "(213) 555-0148"
MATCH = dict(sha256_email_address=sha256(b"optiona.fixture@example.test").hexdigest(),
             sha256_phone_number=sha256(b"+12135550148").hexdigest())
FORM = "form[data-intake-v2][data-planner][data-mounted]"
REPLAY = """r => hflaMeasure.finish('PLAN_MY_PARTY', r, 'hfla_quote_submit', hflaMeasure.snapshot())"""
PREFIX = [["consent", "default", DENIED], ["set", "ads_data_redaction", True],
          ["set", "url_passthrough", False]]
CHALLENGE = """
window.__tokens = 0;
window.turnstile = {
  render(host, opts) {
    if (opts.action !== 'intake_v2' || opts.sitekey !== 'test-qualification') throw Error();
    this.reset = () => opts.callback('offline-widget-' + (++window.__tokens));
    this.reset();
    return 'offline-widget';
  }
};
"""
CLEAR = """() => [localStorage, sessionStorage].every(store =>
    ['hfla_evidence_v4', 'hfla_emitted_v4', 'hfla_auto_entry_v1', 'hfla_attribution',
     'hfla_google_click_touch_v1'].every(key => store.getItem(key) === null))"""


def private_check(value):
    raw = unquote(json.dumps(value, default=str)).lower()
    require(not re.search(r"synthetic|fixture|testcity|@example\.test|213\D*555\D*014[89]|"
                          r"unsentedit|user_data\"?\s*:\s*\{|sha256_(email|phone)|conversion_permit", raw)
            and all(digest not in raw for digest in MATCH.values())
            and RECEIPT["conversion_permit"] not in raw, "private-data")


def privacy(page):
    require(page.url == LOCATION, "clean-address")
    private_check(page.evaluate("() => [location.href, history.state, sessionStorage, localStorage, document.cookie]"))
    private_check(page.context.storage_state(indexed_db=True))


def evidence(snapshot, choice):
    require(snapshot["consent"] == choice, "choice")
    for key in ("first", "latest"):
        touch = snapshot[key]
        require(touch is None if choice == DENIED else touch and touch["params"] == {"gclid": CLICK},
                "touch-fields")
    require(not snapshot.get("attributionConflict"), "unexpected-conflict")


def queue(page, target, choice=GRANTED, converted=False):
    # The stub records exactly what the loader sees before its trusted load event.
    # Leave the site's actual queue, push function and event handlers intact.
    before, commands = page.evaluate("""q => [window.__atLoad,
        Array.from(window[q] || [], c => Array.from(c))]""", target["queue"])
    require(before == PREFIX and commands[:4] == PREFIX + [["consent", "update", choice]], "consent-order")
    require(commands[4][0] == "js" and commands[5][:2] == ["config", target["measurement"]]
            and commands[6][:2] == ["config", AD_ID], "destination-order")
    ga, ads = commands[5][2], commands[6][2]
    require({k: v for k, v in ga.items() if k.startswith("campaign_")} ==
            dict(campaign_source="google", campaign_medium="cpc"), "isolated-click-labels")
    for config in (ga, ads):
        require(config["page_location"] == LOCATION and config["page_referrer"] == config["page_title"] == ""
                and config["send_page_view"] is False and config["allow_google_signals"] is False,
                "config-safety")
        require(config["allow_ad_personalization_signals"] is (choice["ad_personalization"] == "granted")
                and "npa" not in config, "personalization")
    require(ga["allow_enhanced_conversions"] is False and ads["allow_enhanced_conversions"] is True,
            "enhanced-conversion-scope")
    events = commands[7:]
    require(all(len(c) == 3 and c[0] == "event" for c in events), "unexpected-command")
    native = [c for c in events if c[1] == "conversion"]
    expected = ["event", "conversion", dict(send_to=AD_ACTION, transaction_id=ID, user_data=MATCH)]
    require(native == [expected] * int(converted), "native-conversion")
    ga_events = [c for c in events if c[1] != "conversion"]
    require(all(c[2]["send_to"] == target["measurement"] and c[1] not in
                ("generate_lead", "hire_face_painter_form_submit") for c in ga_events), "analytics-destination")
    require(sum(c[1] == "page_view" for c in ga_events) == 1, "page-view")
    leads = [c for c in ga_events if c[1] == "hfla_quote_submit" or
             {"transaction_id", "lead_id", "event_id"}.intersection(c[2])]
    require(leads == [["event", "hfla_quote_submit", dict(send_to=target["measurement"], lead_id=ID,
            transaction_id=ID, event_id=ID, click_evidence="google_marker")]] * int(converted), "analytics-lead")
    private_check(commands[:7] + ga_events)
    require(not re.search(r"gclid|utm_|TEST-OPTION|[?&#]|\bnpa\b", json.dumps(commands, default=str), re.I),
            "queue-privacy")
    return ga_events


def fill(page):
    form = page.locator(FORM)
    require(form.get_attribute("data-demo") is None, "demo-mode")

    def control(name):
        return form.locator(f'[name="{name}"]')

    def advance(number):
        form.locator("button[data-next]").click()
        form.locator(f'[data-panel="{number}"]').wait_for()

    form.locator('[data-panel="1"]').wait_for()
    control("eventType").select_option("birthday-party")
    form.locator('[name="services"][value="face-painting"]').check()
    advance(2)
    control("eventDate").fill(str(date.today() + timedelta(days=45)))
    control("startTime").select_option("09:00")
    control("endTime").select_option("11:00")
    control("city").fill("TestCity")
    control("zip").fill("90001")
    advance(3)
    control("children").fill("40")
    advance(4)
    form.locator('[name="coverageChoice"][value="recommended"]').check()
    advance(5)
    control("firstName").fill("Synthetic")
    control("lastName").fill("Fixture")
    control("preferredContactMethod").select_option("text")
    control("email").fill(EMAIL)
    control("phone").fill(PHONE)
    control("consent").check()
    wait_javascript(page, "() => window.__tokens === 1")
    return form.locator("button[data-send]")


class LocalRoutes:
    def __init__(self, ctx, target, html, csp):
        self.target, self.html, self.csp = target, html, csp
        self.errors, self.keys, self.pending = [], [], {}
        self.policies = self.loaders = self.handoffs = self.widgets = 0
        self.allow_loader = self.server_gpc = self.withdrawn = False
        self.hold_policy = True
        ctx.route("**/*", self.serve)
        ctx.route_web_socket("**/*", lambda ws: (self.errors.append("socket"), ws.close()))
        ctx.on("weberror", lambda _: self.errors.append("script"))
        ctx.expose_binding("__violation", lambda _: self.errors.append("csp"))
        ctx.add_init_script("document.addEventListener('securitypolicyviolation', () => window.__violation())")

    def take(self, page, url):
        deadline = monotonic() + 5
        while url not in self.pending and not self.errors and monotonic() < deadline:
            page.wait_for_timeout(20)
        require(url in self.pending, "missing-" + url.rsplit("/", 1)[1])
        return self.pending.pop(url)

    def serve(self, route):
        req = route.request
        try:
            private_check(req.url)
            if req.method == "GET":
                if req.url in (LOCATION, ENTRY):
                    require(req.is_navigation_request(), "navigation")
                    return route.fulfill(body=self.html, content_type=MIME[".html"],
                                         headers={"content-security-policy": self.csp})
                if req.url == POLICY:
                    self.policies += 1
                    require(req.resource_type == "fetch" and POLICY not in self.pending
                            and "referer" not in req.headers and "cookie" not in req.headers, "policy-request")
                    if self.hold_policy:
                        self.pending[POLICY] = route
                        return
                    if self.server_gpc:
                        require(req.all_headers().get("sec-gpc") == "1", "server-gpc-header")
                    return route.fulfill(json=dict(california=True, gpc=self.server_gpc))
                if req.url == self.target["script"]:
                    self.loaders += 1
                    require(self.allow_loader and req.resource_type == "script" and
                            "referer" not in req.headers, "unexpected-loader")
                    script = "window.__atLoad = Array.from(window[%s], c => Array.from(c));"
                    return route.fulfill(body=script % json.dumps(self.target["queue"]), content_type=MIME[".js"])
                if req.url == WIDGET:
                    self.widgets += 1
                    require(req.resource_type == "script", "widget")
                    return route.fulfill(content_type=MIME[".js"], body=CHALLENGE)
                _, file = approved_file(req.url, ORIGIN)
                require(file.suffix != ".html", "unexpected-page")
                return route.fulfill(content_type=MIME[file.suffix], body=file.read_bytes())

            require(req.method == "POST" and req.url in (QUOTE, CLAIM) and req.url not in self.pending,
                    "unexpected-request")
            headers = req.all_headers()
            require(headers.get("referer") in (None, ORIGIN + "/") and headers.get("origin") == ORIGIN,
                    "post-origin")
            content = "application/json" + ("" if self.withdrawn else "; hfla-capture=2")
            require(headers.get("content-type") == content, "capture-profile")
            body = req.post_data_json
            if req.url == QUOTE:
                require(not self.handoffs and body["intakeVersion"] == "2" and body["inquiryType"] == "quote"
                        and body["source_page"] == PLANNER and body["consent"] is True, "intake")
                require(body["email"].lower() == EMAIL.lower() and body["phone"] == PHONE, "submitted-contact")
                evidence(body["wave4"], DENIED if self.withdrawn else GRANTED)
                require(not any("utm_" in k or "gclid" in k for k in body)
                        and not any(digest in json.dumps(body) for digest in MATCH.values()), "quote-fields")
                self.keys.append(body["quoteRequestIdempotencyKey"])
                require(self.keys[0] and len(self.keys) <= 2 and self.keys[-1] == self.keys[0]
                        and body["cf-turnstile-response"] == "offline-widget-" + str(len(self.keys)), "retry")
                if len(self.keys) == 1:
                    return route.fulfill(status=503, json={"ok": False})
            else:
                self.handoffs += 1
                require(not self.withdrawn and self.handoffs == 1 and len(self.keys) == 2
                        and body == {k: RECEIPT[k] for k in ("lead_id", "conversion_permit")}, "handoff")
            self.pending[req.url] = route
        except Exception as error:
            self.errors.append(error)
            return route.abort("blockedbyclient")


def loaded(page, routes, count, choice=GRANTED):
    wait_javascript(page, "q => window[q]?.some(c => c[1] === 'page_view')", routes.target["queue"])
    require(routes.loaders == routes.policies == count and page.locator("#hfla-choice").is_hidden(),
            "automatic-grant")
    snapshot = page.evaluate("hflaMeasure.snapshot()")
    evidence(snapshot, choice)
    require(page.evaluate("""() => {
        const s = hflaMeasure.snapshot();
        return hflaMeasure.protectedSubmission(s) && Object.isFrozen(s) && Object.isFrozen(s.consent)
          && Object.isFrozen(s.first.params) && Object.isFrozen(s.latest.params);
    }"""), "immutable-capture")
    queue(page, routes.target, choice)
    privacy(page)
    return snapshot


def denied(page, routes, stopped=False):
    evidence(page.evaluate("hflaMeasure.snapshot()"), DENIED)
    require(not page.evaluate("hflaMeasure.event('phone_click')"), "denied-event")
    commands = page.evaluate("q => Array.from(window[q] || [], c => Array.from(c))", routes.target["queue"])
    require(commands == ([["consent", "update", DENIED]] if stopped else []), "denied-queue")
    require(page.evaluate(CLEAR), "evidence-clear")
    require(not page.evaluate("src => Array.from(document.scripts).some(s => s.src === src)",
                              routes.target["script"]), "loader-present")
    privacy(page)


def withdraw(page, routes):
    routes.allow_loader = False
    routes.withdrawn = True
    page.evaluate("""() => {
        document.cookie = '_ga=offline; Path=/';
        document.cookie = '_gcl_aw=offline; Path=/';
        document.cookie = 'functional=keep; Path=/';
    }""")
    require("_gcl_aw=offline" in page.evaluate("document.cookie"), "cookie-fixture")
    page.locator("#hfla-manage").click()
    page.evaluate("""() => document.querySelector('[data-reject]').addEventListener('click', () => {
        window.__blocked = !hflaMeasure.event('phone_click');
    }, {once:true})""")
    page.locator("[data-reject]").click()
    require(page.evaluate("window.__blocked === true"), "withdraw-synchronous")
    require(page.evaluate("document.cookie") == "functional=keep", "cookie-scope")
    denied(page, routes, stopped=True)


def submit(page, routes, accept):
    button = fill(page)
    require(not routes.keys and routes.widgets == 1, "before-send")
    privacy(page)
    button.click()
    page.locator(FORM + " [data-error]").wait_for(state="visible")
    wait_javascript(page, "() => window.__tokens === 2")
    require(len(routes.keys) == 1 and not routes.handoffs, "first-failure")
    if not routes.withdrawn:
        events = queue(page, routes.target)
        steps = [c[2] for c in events if c[1] == "hfla_planner_step"]
        require([s["planner_step"] for s in steps] == [1, 2, 3, 4, 5] and
                all(s["planner_steps"] == 5 for s in steps), "five-step-funnel")
    privacy(page)
    button.click()
    pending = routes.take(page, QUOTE)
    # A password manager can change even disabled fields while the reply is pending.
    # The matching hashes must come from exactly what crossed the submission boundary.
    page.locator(FORM).evaluate("""f => {
        f.elements.email.value = 'unsentedit@example.test';
        f.elements.phone.value = '(213) 555-0149';
    }""")
    pending.fulfill(json=RECEIPT)
    page.locator(FORM + " [data-success]").wait_for()
    privacy(page)
    if routes.withdrawn:
        denied(page, routes, stopped=True)
        require(not routes.handoffs, "denied-handoff")
        return
    claim = routes.take(page, CLAIM)
    queue(page, routes.target)
    claim.fulfill(json=dict(ok=True, accepted=accept, lead_id=ID, conversion_stage="web-lead-received"))
    if accept:
        wait_javascript(page, "() => hflaMeasure.diagnostics().dispatch === 1")
    else:
        page.wait_for_timeout(250)
    require(not page.evaluate(REPLAY, RECEIPT), "repeat-dispatch")
    queue(page, routes.target, converted=accept)
    privacy(page)
    require(routes.handoffs == 1, "handoff-count")


def exercise(ctx, routes, case):
    choice = GRANTED
    if case == "no-personalization":
        choice = {**GRANTED, "ad_personalization": "denied"}
        ctx.add_init_script("""if (location.pathname === '/plan-my-party/') localStorage.setItem('hfla_measurement_preference_v4',
            JSON.stringify({at:Date.now(), consent:%s, generation:crypto.randomUUID()}))""" % json.dumps(choice))
    page = ctx.new_page()
    response = page.goto(ENTRY, wait_until="domcontentloaded")
    require(response.status == 200 and response.body() == routes.html and
            response.header_values("content-security-policy") == [routes.csp], "document")
    policy = routes.take(page, POLICY)
    evidence(page.evaluate("hflaMeasure.snapshot()"), DENIED)
    require(not routes.loaders and page.evaluate(CLEAR) and
            page.evaluate("q => !window[q] && !hflaMeasure.event('phone_click')", routes.target["queue"]),
            "pending-policy")
    routes.hold_policy = False
    if case in ("malformed", "outside-ca"):
        policy.fulfill(json={"california": True} if case == "malformed" else dict(california=False, gpc=False))
        wait_javascript(page, "() => !location.search")
        denied(page, routes)
        require(not routes.loaders and page.locator("[data-accept]").is_disabled() == (case == "malformed"),
                "unresolved-permission")
        return

    routes.allow_loader = True
    policy.fulfill(json=dict(california=True, gpc=False))
    first = loaded(page, routes, 1, choice)
    if case == "no-personalization":
        return
    if case in ("navigator-gpc", "sec-gpc"):
        routes.allow_loader = False
        if case == "navigator-gpc":
            ctx.add_init_script("Object.defineProperty(navigator,'globalPrivacyControl',{value:true})")
        else:
            routes.server_gpc = True
            ctx.set_extra_http_headers({"Sec-GPC": "1"})
        page.reload()
        page.locator("#hfla-gpc").wait_for()
        require(page.locator("[data-accept]").is_disabled() and page.locator("[data-save]").is_disabled()
                and routes.loaders == 1, "gpc-override")
        if routes.server_gpc:
            require(routes.policies == 2, "server-gpc-policy")
        denied(page, routes)
        return

    if case == "withdrawn-intake":
        withdraw(page, routes)
        submit(page, routes, False)
        return

    page.reload()
    require(loaded(page, routes, 2) == first, "retained-click")
    # Check rejection before the ID is reserved, so deduplication cannot mask it.
    require(not page.evaluate(REPLAY, {**RECEIPT, "duplicate": True}) and
            not page.evaluate(REPLAY, {**RECEIPT, "conversion_eligible": False}), "invalid-receipt")
    submit(page, routes, case == "accepted")
    page.reload()
    require(loaded(page, routes, 3) == first and not page.evaluate(REPLAY, RECEIPT), "reload-replay")
    queue(page, routes.target)
    require(routes.handoffs == 1 and len(routes.keys) == 2, "unexpected-retry")
    withdraw(page, routes)
    page.reload()
    wait_javascript(page, "() => document.querySelector('#hfla-choice').hidden")
    denied(page, routes)
    require(routes.loaders == 3 and routes.policies == 4, "withdrawal-reload")


def run():
    target = destination()
    _, file = approved_file(LOCATION, ORIGIN)
    html, csp = file.read_bytes(), offline_policy(PLANNER)
    require(html.count(b'data-cpf-mode="production"') == html.count(b'data-capture-profile="2"') == 1
            and b"data-intake-v2" in html and b'data-sitekey="test-qualification"' in html
            and all(f'data-{key}="{target[key]}"'.encode() in html for key in ("queue", "measurement", "script")),
            "production-v2-build")
    # WebKit cannot fulfill intercepted documents with offline emulation. All
    # engines use a bound, non-listening loopback proxy as a second barrier.
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        proxy = {"server": "http://127.0.0.1:" + str(sink.getsockname()[1])}
        for engine, mobile in ((pw.chromium, False), (pw.webkit, True)):
            with engine.launch(proxy=proxy) as browser:
                for case in ("accepted", "rejected-ack", "withdrawn-intake", "no-personalization",
                             "navigator-gpc", "sec-gpc", "malformed", "outside-ca"):
                    ctx = browser.new_context(service_workers="block", accept_downloads=False,
                        viewport=dict(width=390, height=844) if mobile else dict(width=1440, height=940),
                        has_touch=mobile, is_mobile=mobile, timezone_id="America/Los_Angeles")
                    ctx.set_default_timeout(10000)
                    routes = LocalRoutes(ctx, target, html, csp)
                    try:
                        exercise(ctx, routes, case)
                        require(not routes.pending, "unresolved-request")
                    except Exception:
                        print("FAIL", engine.name, case, flush=True)
                        raise
                    finally:
                        ctx.close()
                        if routes.errors:
                            issue = routes.errors[0]
                            if isinstance(issue, Exception):
                                raise issue
                            raise AssertionError(issue)
                    print("PASS", engine.name, case, flush=True)


if __name__ == "__main__":
    try:
        run()
    except Exception as error:
        # Never print Playwright diagnostics, request bodies, permits or contacts.
        safe = type(error) is AssertionError and re.fullmatch("[a-z-]{1,60}", str(error))
        label = str(error) if safe else type(error).__name__
        trace = error.__traceback__
        while trace.tb_next and trace.tb_next.tb_frame.f_code.co_filename == __file__:
            trace = trace.tb_next
        sys.exit(f"FAIL offline Option A {label} line {trace.tb_lineno}")
