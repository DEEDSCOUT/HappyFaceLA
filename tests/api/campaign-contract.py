"""Exercise competing and uncontested entries against the actual compiled planner."""
import json
import socket
import sys
from urllib.parse import urlencode

from playwright.sync_api import sync_playwright
import planner_parent as pp
from c9consent import production

# Positive fixtures use a real supported channel name with fictional identifiers.
# The former synthetic source, medium and platform are separate adverse inputs.
GOOD = dict(utm_source="google", utm_medium="cpc", utm_source_platform="Google Ads")
OTHER = dict(utm_source="testsearch", utm_medium="testclick")
EXTRA = dict(utm_campaign="testparty", utm_term="safeterm", utm_content="hero_a")
CELLS = (
    ("approved", GOOD),
    ("other-source", {**GOOD, "utm_source": "testsearch"}),
    ("other-medium", {**GOOD, "utm_medium": "testclick"}),
    ("other-platform", {**GOOD, "utm_source_platform": "testplatform"}),
    ("other-channel", OTHER),
    ("other-all", {**OTHER, "utm_source_platform": "testplatform", "utm_id": "testgroup",
                   "utm_creative_format": "testformat", "utm_marketing_tactic": "testtactic"}),
    ("denied", GOOD),
)


def walk(browser, marker, name, fields, target, document):
    html, policy = document
    ctx = browser.new_context(service_workers="block", accept_downloads=False,
                              timezone_id="America/Los_Angeles")
    ctx.set_default_timeout(8000)
    tags = {**fields, **EXTRA}
    inputs = {**tags, marker: "TEST-PLANNER"}
    start = pp.LOCATION + "?" + urlencode({**inputs, "first_name": "Private-Query"})
    allowed, loaders, errors = False, [], []

    def serve(route):
        req = route.request
        try:
            pp.require(req.method == "GET", "unexpected-method")
            if req.url == start and req.is_navigation_request():
                return route.fulfill(body=html, content_type=pp.MIME[".html"],
                                     headers={"content-security-policy": policy})
            if req.url == target["script"]:
                pp.require(allowed and req.resource_type == "script" and "referer" not in req.headers, "loader")
                loaders.append(True)
                return route.fulfill(content_type=pp.MIME[".js"], body="/* inert */")
            if req.url == "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit":
                pp.require(req.resource_type == "script", "widget")
                return route.fulfill(content_type=pp.MIME[".js"],
                                     body="window.turnstile={render(){return 'offline'},reset(){}};")
            _, file = pp.approved_file(req.url, pp.ORIGIN)
            pp.require(file.suffix != ".html", "unexpected-navigation")
            return route.fulfill(content_type=pp.MIME[file.suffix], body=file.read_bytes())
        except Exception:
            errors.append("blocked")
            return route.abort("blockedbyclient")

    ctx.route("**/*", serve)
    production.install_policy(ctx)
    ctx.route_web_socket("**/*", lambda ws: (errors.append("socket"), ws.close()))
    ctx.on("weberror", lambda _: errors.append("script"))
    ctx.on("requestfailed", lambda _: errors.append("request"))
    ctx.on("console", lambda m: errors.append("console") if m.type == "error" else None)
    page = ctx.new_page()
    try:
        pp.require(page.goto(start).status == 200, "document")
        before = page.evaluate("hflaMeasure.snapshot()")
        pp.require(page.url == pp.LOCATION and not loaders, "clean-address")
        pp.require(before["consent"] == pp.DENIED and before["first"] is before["latest"] is None, "before")
        allowed = name != "denied"
        page.locator("[data-accept]" if allowed else "[data-reject]").click()
        page.locator("#hfla-choice").wait_for(state="hidden")
        if allowed:
            pp.wait_javascript(page, "q => window[q]?.some(c => c[1] === 'page_view')", target["queue"])
        observed = page.evaluate("hflaMeasure.snapshot()")
        pp.require(observed["consent"] == (pp.GRANTED if allowed else pp.DENIED), "choice")
        for key in ("first", "latest"):
            touch = observed[key]
            expected = inputs if name == "approved" else tags
            pp.require(touch["params"] == expected if allowed else touch is None, "attribution")
        commands = page.evaluate("q=>Array.from(window[q]||[],c=>Array.from(c))", target["queue"])
        if allowed:
            v2 = b"data-intake-v2" in html
            configs = [c for c in commands if c[0] == "config"]
            pp.require(commands[5][:2] == ["config", target["measurement"]]
                       and configs == [commands[5]] + ([production.ads_config(pp.PLANNER)] if v2 else []),
                       "destination-config")
            pp.require(all(c[0] == "event" and c[2]["send_to"] == target["measurement"]
                           and c[1] != "conversion" and "user_data" not in c[2]
                           for c in commands[6 + int(v2):]), "pre-conversion")
            cfg = commands[5][2]
            pp.require(cfg["allow_ad_personalization_signals"] is v2
                       and cfg["allow_enhanced_conversions"] is False, "destination-privacy")
            if name == "approved":
                pp.require(cfg.get("campaign_source") == "google" and cfg.get("campaign_medium") == "cpc",
                           "approved-channel")
                pp.require("attributionConflict" not in observed, "false-conflict")
            else:
                pp.require(observed.get("attributionConflict") is True, "lost-conflict")
                pp.require((cfg.get("campaign_source", "").lower(), cfg.get("campaign_medium", "").lower())
                           != ("google", "cpc"), "false-paid-credit")
            raw = json.dumps(commands, default=str)
            pp.require(all(x not in raw for x in ("TEST-PLANNER", "utm_", "Private-Query",
                                                   "google_marker", "attributionConflict")), "private-data")
        else:
            pp.require(not commands, "denied-commands")
        pp.require(len(loaders) == int(allowed) and not errors, "delivery")
    finally:
        ctx.close()


def main():
    pp.require(__debug__ and sys.argv[1:] in (["legacy-consent"], ["current"]), "build")
    target = pp.destination()
    document = production.documents(target)[pp.PLANNER]
    pp.require(("data-intake-v2" in document[0].decode()) == (sys.argv[1] == "current"), "wrong-build")
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        proxy = {"server": "http://127.0.0.1:" + str(sink.getsockname()[1])}
        for engine in (pw.chromium, pw.webkit):
            passed = 0
            with engine.launch(proxy=proxy) as browser:
                for marker in ("gclid", "gbraid", "wbraid"):
                    for name, fields in CELLS:
                        try:
                            walk(browser, marker, name, fields, target, document)
                        except Exception as exc:
                            code = str(exc) if type(exc) is AssertionError and str(exc).replace("-", "").isalpha() else type(exc).__name__
                            raise SystemExit(f"FAIL {engine.name} {marker} {name} {code}") from None
                        passed += 1
            pp.require(passed == 21, "coverage")
            print("PASS", engine.name, "21/21", flush=True)


if __name__ == "__main__":
    main()
