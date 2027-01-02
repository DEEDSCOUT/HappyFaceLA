"""Offline grant changes during a V1 eligibility check or V1/V2 key reservation."""
from importlib import import_module
import socket
import sys

from playwright.sync_api import sync_playwright
from planner_parent import CHECK, CLAIM, MIME, ORIGIN, PLANNER, QUOTE, ROOT, approved_file, destination, require
from c9consent.offline import DENIED, complete_planner, wait_javascript
from c9consent import production
from cpf.hosted import RECEIPT, offline_policy

legacy = import_module("consent-legacy")
intake = import_module("v2-conversion")

# Emulate a departure before any fresh planner interaction. Wait for step 7
# because a pagehide earlier would deliberately cancel the eligibility check.
CHANGE = """stale => {
    document.querySelector('#hfla-manage').click();
    if (stale) {
        document.querySelector('[data-reject]').click();
        document.querySelector('#hfla-manage').click();
    }
    document.querySelector('[data-accept]').click();
    const depart = () => {
        dispatchEvent(new Event('pagehide'));
        dispatchEvent(new Event('pageshow'));
        window.__departed = true;
    };
    const progress = document.querySelector('#wizard-progress-bar[aria-valuenow="6"]');
    if (!progress) return depart();
    const observer = new MutationObserver(() => {
        if (progress.getAttribute('aria-valuenow') !== '7') return;
        observer.disconnect();
        depart();
    });
    observer.observe(progress, {attributes:true});
}"""


def exercise(context, version, mode, stale, target):
    path, endpoint, success = ((PLANNER, QUOTE, "form[data-planner] [data-success]") if version == "v2"
                               else legacy.FORMS[mode])
    uri = ORIGIN + path + "?service=face-painting&gclid=TEST-PRIOR"
    html = (ROOT / "dist" / path.strip("/") / "index.html").read_bytes()
    require(b'data-cpf-mode="production"' in html and (b"data-intake-v2" in html) == (version == "v2"), "build")
    posts, loaders, issues, pending = [], [], [], []

    def intercept(route):
        req = route.request
        try:
            if req.method == "GET":
                if req.url == uri:
                    return route.fulfill(body=html, content_type=MIME[".html"],
                                         headers={"content-security-policy": offline_policy(path)})
                if req.url == target["script"]:
                    require("referer" not in req.headers, "loader")
                    loaders.append(True)
                    return route.fulfill(body="/* inert */", content_type=MIME[".js"])
                if req.url == intake.CHALLENGE and version == "v2":
                    return route.fulfill(body=intake.WIDGET, content_type=MIME[".js"])
                _, asset = approved_file(req.url, ORIGIN)
                require(asset.suffix != ".html", "asset")
                return route.fulfill(body=asset.read_bytes(), content_type=MIME[asset.suffix])
            require(req.method == "POST", "method")
            if req.url == ORIGIN + CHECK and mode == "wizard":
                page.evaluate(CHANGE, stale)
                pending.append(True)
                return route.fulfill(status=503, json={"ok": False})
            if req.url == ORIGIN + endpoint:
                pending.append(req.post_data_json["wave4"])
                posts.append(endpoint)
                return route.fulfill(json=RECEIPT)
            require(req.url == ORIGIN + CLAIM and posts == [endpoint], "claim")
            posts.append(CLAIM)
            return route.fulfill(json=dict(ok=True, accepted=True, lead_id=RECEIPT["lead_id"],
                                           conversion_stage="web-lead-received"))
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
    if mode == "wizard":
        complete_planner(page)
        require(page.locator("#rec-refresh-message").text_content() and page.locator("#btn-submit-quote").is_enabled(),
                "manual-request")
    else:
        button = (intake.fill_planner(page, lambda element: element.click()) if version == "v2"
                  else legacy.fill(page, mode))
        # Pause the real digest between its resolution and the product's continuation.
        page.evaluate("""stale => {
            const digest = crypto.subtle.digest.bind(crypto.subtle);
            crypto.subtle.digest = async (...args) => {
                const hash = await digest(...args);
                crypto.subtle.digest = digest;
                (""" + CHANGE + """)(stale);
                return hash;
            };
        }""", stale)
        button.click()
        page.locator(success).wait_for()
        if not stale:
            wait_javascript(page, "() => hflaMeasure.diagnostics().dispatch === 1")
    if stale:
        wait_javascript(page, "q => Array.from(frames).some(w=>w[q]?.some(c=>c[0]==='config'))", target["queue"])
    page.wait_for_timeout(200)
    require(len(pending) == 1 and len(loaders) == 1 + int(stale) and not issues and
            page.evaluate("window.__departed && !window.__policyError"), "isolation")
    events = page.evaluate("""q => [window,...Array.from(frames)].flatMap(w=>
        Array.from(w[q] || []).filter(c=>c[0]==='event').map(c=>[c[1],c[2].planner_step]))""", target["queue"])
    names = [name for name, _ in events]
    if mode == "wizard":
        errors = page.evaluate("hflaMeasure.plannerDiagnostics().map(x=>x.error_reason)")
        require(not posts and errors == ([] if stale else ["eligibility"]), "eligibility-error")
        steps = [step for name, step in events if name == "hfla_planner_step"]
        require((steps == [8] if stale else steps[-2:] == [7, 8]), "eligibility-steps")
        require(names.count("hfla_planner_error") == int(not stale), "eligibility-send")
    else:
        if stale:
            require(pending[0]["consent"] == DENIED and pending[0]["latest"] is pending[0]["first"] is None,
                    "late-grant")
            require(posts == [endpoint] and not events, "late-claim")
        else:
            require(posts == [endpoint, CLAIM] and pending[0]["latest"]["params"]["gclid"] == "TEST-PRIOR",
                    "unchanged")
    require(names.count("hfla_planner_exit") == int(not stale and mode in ("wizard", "planner")), "exit")


def main(version):
    require(version in ("v1", "v2"), "version")
    target = destination()
    failures = 0
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(("127.0.0.1", 0))
        for engine in (pw.chromium, pw.webkit):
            with engine.launch(proxy={"server": "http://127.0.0.1:" + str(sink.getsockname()[1])}) as browser:
                for mode in (("planner",) if version == "v2" else legacy.FORMS):
                    for stale in (True, False):
                        context = browser.new_context(service_workers="block", accept_downloads=False,
                                                      viewport={"width": 1440, "height": 960})
                        context.set_default_timeout(7000)
                        case = (version, engine.name, mode, "regrant" if stale else "renew")
                        try:
                            exercise(context, version, mode, stale, target)
                            print("PASS", *case, flush=True)
                        except Exception as exc:
                            failures += 1
                            trace = exc.__traceback__
                            assert trace
                            while trace.tb_next and trace.tb_next.tb_frame.f_code.co_filename == __file__:
                                trace = trace.tb_next
                            code = str(exc) if type(exc) is AssertionError else type(exc).__name__
                            print("FAIL", *case, code, trace.tb_lineno, flush=True)
                        finally:
                            context.close()
    return int(failures > 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
