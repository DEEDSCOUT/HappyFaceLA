"""After npm run build, run python -B tests/api/planner_estimates.py with Playwright."""

from datetime import date, timedelta
import json
import os
from pathlib import Path
from shutil import which
from subprocess import run
import sys
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "dist"
ORIGIN = "https://planner.invalid"


def fixture(body, blocked, submitting):
    result = run(
        [which("node"), "--permission", "--allow-fs-read=.", "tests/api/planner-estimates.mjs", "--browser"],
        cwd=ROOT,
        env={"SystemRoot": os.environ["SystemRoot"]} if sys.platform == "win32" else {},
        input=json.dumps(dict(body=body, blocked=blocked, submitting=submitting)).encode(),
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 0, "isolated handler failed"
    return json.loads(result.stdout)


def check_quote_only(page):
    wizard = page.locator("#hfla-wizard")
    text = wizard.inner_text().lower()
    assert "$" not in text and "availability hold" not in text and "estimated price" not in text
    assert not wizard.locator(':is([href*="checkout"], [id*="reserve"], #rec-pricing-panel, #rec-price-display)').count()


def exercise(browser, bucket, count, travel, blocked):
    context = browser.new_context(
        viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True,
        service_workers="block", accept_downloads=False,
    )
    context.set_default_timeout(5000)
    posts, errors = [], []
    block_slot = False

    def intercept(route):
        req = route.request
        url = urlsplit(req.url)
        same = req.url == ORIGIN + url.path
        if same and req.method == "GET":
            file = (DIST / url.path.lstrip("/")).resolve()
            if file.is_dir():
                file /= "index.html"
            if file.is_relative_to(DIST) and file.is_file():
                return route.fulfill(path=file)
        if req.method != "GET":
            posts.append(url.path)
            if same and req.method == "POST" and url.path in ("/api/booking-eligibility", "/api/quote-request"):
                submitting = url.path == "/api/quote-request"
                return route.fulfill(json=fixture(req.post_data_json, block_slot and not submitting, submitting))
        route.abort()

    context.route("**/*", intercept)
    context.route_web_socket("**/*", lambda socket: socket.close())
    page = context.new_page()
    page.on("pageerror", lambda _: errors.append(True))
    page.add_init_script("""window.cls = 0;
        new PerformanceObserver(list => {
          for (const e of list.getEntries()) if (!e.hadRecentInput) window.cls += e.value;
        }).observe({type:'layout-shift',buffered:true})""")
    page.goto(ORIGIN + "/plan-my-party/")
    page.wait_for_timeout(650)
    nxt = page.locator("#btn-next")
    for field, value in [
        ("eventType", "birthday-party"), ("services", "face-painting"), ("kidsCountBucket", bucket),
        ("designStyle", "standard-party"), ("selectedDuration", "120"),
    ]:
        page.locator(f'label:has(input[name="{field}"][value="{value}"])').tap()
        if field == "kidsCountBucket":
            page.locator("#field-kidsExact").fill(str(count))
        nxt.tap()
    event_date = date.today() + timedelta(days=45)
    page.locator("#field-eventDate").fill(str(event_date))
    page.locator("#field-eventTimePreset").select_option("14:00")
    location = "Fixture <b>Park</b>"
    page.locator("#field-eventCity").fill(location)
    page.locator("#field-travelBand").select_option(travel)
    nxt.tap()
    summary = page.locator("#rec-custom-summary-rows")
    summary.get_by_text("Custom quote", exact=True).wait_for()
    assert summary.get_by_text(str(count), exact=True).is_visible()
    assert summary.get_by_text("2 hours", exact=True).is_visible()
    assert summary.get_by_text(location, exact=True).is_visible() and not summary.locator("b").count()
    check_quote_only(page)
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    if blocked:
        # A newly blocked time must show the updated status and still allow a request.
        block_slot = True
        page.locator("#btn-edit-answers").tap()
        page.locator("#field-eventDate").fill(str(event_date + timedelta(days=1)))
        nxt.tap()
        page.get_by_text("Requested time unavailable", exact=True).wait_for()
        check_quote_only(page)
    page.locator(".wizard-step7-cta:visible").tap()
    page.locator("#field-firstName").fill("Synthetic")
    page.locator("#field-lastName").fill("Fixture")
    page.locator("#field-email").fill("fixture" + chr(64) + "example.invalid")
    page.locator("#field-contact-method").select_option("email")
    page.locator("#field-consent5").check()
    page.locator("#btn-submit-quote").tap()
    page.locator("#wizard-confirm-reference").wait_for()
    page.wait_for_timeout(650)
    check_quote_only(page)
    assert not errors
    assert posts == ["/api/booking-eligibility"] * (2 if blocked else 1) + ["/api/quote-request"]
    assert page.evaluate("window.cls") == 0
    context.close()


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(
        channel="msedge" if sys.platform == "win32" else None,
        args=["--disable-background-networking", "--no-pings", "--host-resolver-rules=MAP * ~NOTFOUND"],
    )
    for blocked in (False, True):
        exercise(browser, "19-25", 22, "30", blocked)
        exercise(browser, "19-25", 25, "30", blocked)
        exercise(browser, "1-10", 8, "0", blocked)
    browser.close()
    print("PASS 6 mobile custom quotes, 3 blocked edits, zero layout shift, no prices, holds or Checkout requests")
