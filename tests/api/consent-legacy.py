"""Run on a local production-mode V1 build, with all browser requests intercepted."""
from datetime import date, timedelta
import socket
import sys

from playwright.sync_api import sync_playwright

from planner_parent import CHECK, CLAIM, EVENT, MIME, ORIGIN, PLANNER, QUOTE, ROOT, approved_file, destination, require
from c9consent.offline import DENIED, complete_planner, wait_javascript
from c9consent import production
from cpf.hosted import RECEIPT, offline_policy

LEAD = "/api/lead"
FORMS = {
    "wizard": (PLANNER, QUOTE, "#wizard-confirm-reference"),
    "quote": ("/contact/", LEAD, "[data-form-success]"),
    "packages": ("/packages/", LEAD, "[data-form-success]"),
    "hire-face-painter": ("/hire-face-painter-los-angeles/", QUOTE, "[data-hire-face-painter-success]"),
}


def fill(page, mode):
    if mode == "wizard":
        complete_planner(page)
        return page.locator("#btn-submit-quote")
    form = page.locator(f"form[data-{mode}-form]")
    for field in form.locator("input[required]").all():
        kind = field.get_attribute("type")
        if kind == "checkbox":
            field.check()
        else:
            field.fill({"date": str(date.today() + timedelta(days=45)), "time": "13:30", "tel": "2135550100",
                        "number": "12", "email": "fixture@example.test"}.get(kind or "", "Fixture"))
    if mode == "packages":
        form.locator("select[required]").select_option("Face Painting")
    if mode == "quote":
        form.locator('[value="Face Painting"]').check()
    return form.locator("button[type=submit]")


def check(context, mode, target):
    path, api, success = FORMS[mode]
    entry = ORIGIN + path + "?gclid=TEST-RETIRED&service=face-painting"
    requests, issues, loaders = [], [], []
    html = (ROOT / "dist" / path.strip("/") / "index.html").read_bytes()
    require(b"data-intake-v2" not in html and b'data-cpf-mode="production"' in html, "build")

    def intercept(route):
        req = route.request
        try:
            if req.method == "GET":
                if req.url == entry:
                    return route.fulfill(content_type=MIME[".html"], body=html,
                                         headers={"content-security-policy": offline_policy(path)})
                if req.url == target["script"]:
                    require("referer" not in req.headers, "loader-referrer")
                    loaders.append(True)
                    return route.fulfill(content_type=MIME[".js"], body="/* inert */")
                _, asset = approved_file(req.url, ORIGIN)
                require(asset.suffix != ".html", "unexpected-navigation")
                return route.fulfill(content_type=MIME[asset.suffix], body=asset.read_bytes())
            require(req.method == "POST", "method")
            if req.url == ORIGIN + CHECK and mode == "wizard":
                return route.fulfill(json=dict(ok=True, status="instant-book", availability={"canEstimate": True},
                                               pricing={"eventTotalCents": 27500}))
            if req.url == ORIGIN + api:
                snapshot = req.post_data_json["wave4"]
                require(snapshot["latest"] is snapshot["first"] is None, "old-marker")
                requests.append(api)
                return route.fulfill(json=RECEIPT)
            require(req.url == ORIGIN + CLAIM and requests == [api], "claim")
            requests.append(CLAIM)
            return route.fulfill(json=dict(ok=True, accepted=True, lead_id=RECEIPT["lead_id"],
                                           conversion_stage="web-lead-received"))
        except Exception:
            issues.append("unexpected-request")
            return route.abort()

    context.route("**/*", intercept)
    production.install_policy(context)
    context.route_web_socket("**/*", lambda ws: (issues.append("socket"), ws.close()))
    context.on("weberror", lambda _: issues.append("script"))
    context.on("console", lambda m: issues.append("console") if m.type == "error" else None)
    page = context.new_page()
    page.goto(entry)
    page.locator("[data-accept]").click()
    wait_javascript(page, "q => window[q]?.some(c=>c[1]==='page_view')", target["queue"])
    button = fill(page, mode)
    page.locator("#hfla-manage").click()
    page.locator("[data-reject]").click()
    page.locator("#hfla-manage").click()
    page.locator("[data-accept]").click()
    button.click()
    page.locator(success).wait_for()
    page.wait_for_timeout(300)
    require(requests == [api, CLAIM], "claim")
    wait_javascript(page, "() => hflaMeasure.diagnostics().dispatch === 1")
    require(page.evaluate("""([q, name]) => {
      const fresh = Array.from(window.frames).find(w=>w[q]);
      const rows = Array.from(fresh[q], c=>Array.from(c));
      const quotes = rows.filter(c=>c[1]===name);
      window.retiredQueue = fresh[q];
      return !fresh.document.referrer.includes("TEST-RETIRED") &&
        !JSON.stringify(rows).includes("TEST-RETIRED") && quotes.length === 1 &&
        quotes[0][2].click_evidence === 'unknown' && !rows.some(c=>c[1]==='page_view');
    }""", [target["queue"], EVENT]), "isolated-queue")
    page.locator("#hfla-manage").click()
    page.locator("[data-reject]").click()
    require(page.evaluate("Array.from(retiredQueue, c => Array.from(c))") == [["consent", "update", DENIED]],
            "retired-queue")
    require(page.evaluate("window.frames.length === 0 && !hflaMeasure.event('phone_click')"), "disposed")
    require(len(loaders) == 2 and not issues, "isolation")


def main():
    target = destination()
    failures = 0
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        with pw.chromium.launch(proxy={"server": "http://127.0.0.1:" + str(sink.getsockname()[1])}) as browser:
            for mode in FORMS:
                ctx = browser.new_context(service_workers="block", accept_downloads=False)
                ctx.set_default_timeout(6000)
                try:
                    check(ctx, mode, target)
                    print("PASS", mode, flush=True)
                except Exception as exc:
                    failures += 1
                    trace = exc.__traceback__
                    assert trace
                    while trace.tb_next and trace.tb_next.tb_frame.f_code.co_filename == __file__:
                        trace = trace.tb_next
                    print("FAIL", mode, str(exc) if type(exc) is AssertionError else type(exc).__name__,
                          trace.tb_lineno, flush=True)
                finally:
                    ctx.close()
    return int(failures > 0)


if __name__ == "__main__":
    sys.exit(main())
