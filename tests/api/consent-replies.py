"""Exercise delayed failures against the active local V1 or V2 production build.

Run python -B tests/api/consent-replies.py v1 or v2. No real network.
"""
from importlib import import_module
import socket
import sys

from playwright.sync_api import sync_playwright
from planner_parent import CHECK, MIME, ORIGIN, PLANNER, QUOTE, approved_file, destination, require
from c9consent.offline import complete_planner, wait_javascript
from c9consent import production

v2 = import_module("v2-conversion")


def exercise(context, version, phase, target, html, policy):
    uri = ORIGIN + PLANNER + "?service=face-painting&gclid=TEST-PRIOR"
    issues, pending, loaders = [], [], []

    def intercept(route):
        req = route.request
        try:
            if req.method == "GET":
                if req.url == uri:
                    return route.fulfill(body=html, content_type=MIME[".html"],
                                         headers={"content-security-policy": policy})
                if req.url == target["script"]:
                    require("referer" not in req.headers, "loader")
                    loaders.append(True)
                    return route.fulfill(body="/* inert */", content_type=MIME[".js"])
                if req.url == v2.CHALLENGE and version == "v2":
                    return route.fulfill(body=v2.WIDGET, content_type=MIME[".js"])
                _, asset = approved_file(req.url, ORIGIN)
                require(asset.suffix != ".html", "asset")
                return route.fulfill(body=asset.read_bytes(), content_type=MIME[asset.suffix])
            require(req.method == "POST", "method")
            if req.url == ORIGIN + CHECK and version == "v1":
                return route.fulfill(json=dict(ok=True, status="instant-book", availability={"status": "unknown"},
                                               pricing={"eventTotalCents": 27500}))
            require(req.url == ORIGIN + QUOTE and not pending, "unexpected-post")
            pending.append(route)
        except Exception:
            issues.append("blocked")
            return route.abort()

    context.route("**/*", intercept)
    production.install_policy(context)
    context.route_web_socket("**/*", lambda ws: (issues.append("socket"), ws.close()))
    context.on("weberror", lambda _: issues.append("script"))
    context.add_init_script("document.addEventListener('securitypolicyviolation', () => window.__policyError = true)")
    page = context.new_page()
    page.goto(uri)
    page.locator("[data-accept]").click()
    wait_javascript(page, "q => window[q]?.some(c => c[1] === 'page_view')", target["queue"])
    if version == "v2":
        button = v2.fill_planner(page, lambda element: element.click())
        message = page.locator("form[data-planner] [data-error]")
        field = page.locator("form[data-planner] [name=firstName]")
    else:
        complete_planner(page)
        button = page.locator("#btn-submit-quote")
        message = page.locator("#step8-error")
        field = page.locator("#field-firstName")
    original = field.input_value()
    with page.expect_request(ORIGIN + QUOTE):
        button.click()
    # The request event may precede the routing callback in WebKit.
    for _ in range(100):
        if pending:
            break
        page.wait_for_timeout(20)
    require(len(pending) == 1 and pending[0].request.post_data_json["wave4"]["latest"], "submitted")
    stale = phase != "active"
    if stale:
        page.locator("#hfla-manage").click()
        page.locator("[data-reject]").click()
        page.locator("#hfla-manage").click()
        page.locator("[data-accept]").click()
        wait_javascript(page, """q => Array.from(window.frames).some(w =>
            w[q]?.some(c=>c[0] === 'config'))""", target["queue"])
    if phase == "network":
        pending[0].abort()
    elif phase == "invalid":
        pending[0].fulfill(status=200, json={"ok": True})
    else:
        pending[0].fulfill(status=422, json={"ok": False})
    message.wait_for(state="visible")
    require(message.inner_text().strip() and field.input_value() == original and button.is_enabled(), "feedback")
    require(len(loaders) == (2 if stale else 1) and not issues and not page.evaluate("!!window.__policyError"),
            "isolation")
    commands = page.evaluate("""q => [window,...Array.from(window.frames)].flatMap(w=>
        Array.from(w[q] || [], row=>row[1]))""", target["queue"])
    diagnostics = page.evaluate("hflaMeasure.plannerDiagnostics()")
    require(not {"hfla_quote_submit", "hfla_planner_accepted", "conversion"}.intersection(commands),
            "invalid-acceptance")
    require(commands.count("hfla_planner_error") == int(not stale) and len(diagnostics) == int(not stale),
            "stale-error")


def main(version):
    target = destination()
    html, policy = production.documents(target)[PLANNER]
    require(version in ("v1", "v2") and (b"data-intake-v2" in html) == (version == "v2"), "wrong-build")
    failures = 0
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        for engine in (pw.chromium, pw.webkit):
            with engine.launch(proxy={"server": "http://127.0.0.1:" + str(sink.getsockname()[1])}) as browser:
                for phase in ("rejected", "invalid", "network", "active"):
                    context = browser.new_context(service_workers="block", accept_downloads=False,
                                                  viewport={"width": 1440, "height": 960})
                    context.set_default_timeout(8000)
                    try:
                        exercise(context, version, phase, target, html, policy)
                        print("PASS", version, engine.name, phase, flush=True)
                    except Exception as exc:
                        failures += 1
                        trace = exc.__traceback__
                        assert trace
                        while trace.tb_next and trace.tb_next.tb_frame.f_code.co_filename == __file__:
                            trace = trace.tb_next
                        code = str(exc) if type(exc) is AssertionError else type(exc).__name__
                        print("FAIL", version, engine.name, phase, code, trace.tb_lineno, flush=True)
                    finally:
                        context.close()
    return int(failures > 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
