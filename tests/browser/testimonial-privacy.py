"""Run after npm run build. Only the compiled page and an in-memory POST stub can respond."""

from pathlib import Path
import re
import sys

from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parents[2] / "dist"
PAGE = "https://forms.invalid/share-your-experience/"
API = "https://forms.invalid/api/testimonial"
HTML = (DIST / "share-your-experience/index.html").read_text(encoding="utf-8")
CSP = next(line.split(": ", 1)[1] for line in (DIST / "_headers").read_text(encoding="utf-8").splitlines()
           if line.strip().startswith("Content-Security-Policy:"))


def exercise(browser, mode):
    context = browser.new_context(java_script_enabled=mode != "off", service_workers="block", offline=True)
    # Simulate late initialization by holding only the form's inline script, then
    # installing its exact compiled text under the original hash policy.
    [script] = [tag for tag in re.findall(r"<script>.*?</script>", HTML, re.S) if "testimonial-form" in tag]
    html = HTML.replace(script, "") if mode == "late" else HTML
    submissions = []
    unexpected = []

    def intercept(route):
        request = route.request
        if request.url == PAGE and request.method == "GET":
            return route.fulfill(body=html, content_type="text/html", headers={"Content-Security-Policy": CSP})
        if request.url == API and request.method == "POST" and request.resource_type == "fetch":
            submissions.append(request.headers.get("content-type"))
            return route.fulfill(json={"ok": True})
        if request.is_navigation_request() or request.method != "GET" or "/api/" in request.url:
            unexpected.append(request.method)
        route.abort()

    context.route("**/*", intercept)
    context.route_web_socket("**/*", lambda socket: socket.close())
    page = context.new_page()
    page.goto(PAGE)
    form = page.locator("#testimonial-form")
    button = page.locator("#testimonial-submit-btn")
    notice = page.locator("#testimonial-loading")
    assert form.get_attribute("method") == "post" and form.get_attribute("action") == "/api/testimonial"
    if mode != "ready":
        assert form.get_attribute("inert") is not None and button.is_disabled()
        assert notice.is_visible() and "JavaScript" in notice.inner_text() and "Nothing has been sent" in notice.inner_text()
        assert page.locator("#t-first-name").evaluate("el => { el.focus(); return document.activeElement !== el; }")
        page.keyboard.press("Enter")
        assert not submissions and not unexpected and page.url == PAGE
    if mode == "late":
        page.add_script_tag(content=script.removeprefix("<script>").removesuffix("</script>"))
    if mode != "off":
        assert form.get_attribute("inert") is None and button.is_enabled() and notice.is_hidden()
        page.fill("#t-first-name", "Synthetic")
        page.fill("#t-city", "FixtureCity")
        page.select_option("#t-event-type", index=1)
        page.locator('[name="services_booked"]').first.check()
        page.fill("#t-testimonial", "Synthetic feedback for offline testing.")
        page.fill("#t-contact", "synthetic@example.invalid")
        page.check("#t-consent-publish")
        page.check("#t-consent-details")
        button.click()
        page.wait_for_function("!document.getElementById('testimonial-success').classList.contains('hidden')")
        assert submissions == ["application/json"] and not unexpected and page.url == PAGE
    context.close()
    print(f"PASS testimonial form, JavaScript {mode}")


if __name__ == "__main__":
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            channel="msedge" if sys.platform == "win32" else None,
            args=["--disable-background-networking", "--no-pings", "--host-resolver-rules=MAP * ~NOTFOUND"],
        )
        for mode in ("off", "late", "ready"):
            exercise(browser, mode)
        browser.close()
