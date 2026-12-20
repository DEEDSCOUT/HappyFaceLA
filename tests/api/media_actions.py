"""Run python -B tests/api/media_actions.py after the release build. No network."""

from html.parser import HTMLParser
from pathlib import Path
import re
import sys
from time import sleep
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright

DIST = Path(__file__).resolve().parents[2] / "dist"
ORIGIN = "https://media.invalid"
HIRE = "/hire-face-painter-los-angeles/"
PLAN = "/plan-my-party/"
PAGES = {"/": "/plan-my-party/", "/packages/": "#availability",
         "/pricing/": "#quote", HIRE: "#availability-form", PLAN: None}
HEROES = {"/", "/packages/", HIRE}


class Contract(HTMLParser):
    def __init__(self):
        super().__init__()
        self.actions = []

    def handle_starttag(self, tag, attrs):
        item = dict(attrs)
        if tag == "form":
            self.actions.append((item.get("method"), item.get("action")))
        if tag == "img":
            assert int(item["width"]) > 0 and int(item["height"]) > 0


def contracts():
    forms = ["/contact/", "/packages/", "/pricing/", PLAN, HIRE,
             "/corporate-event-face-painting-los-angeles/",
             "/kids-birthday-party-entertainment-los-angeles/",
             "/school-festival-face-painting-los-angeles/",
             "/soccer-fan-face-painting-los-angeles/"]
    for route in forms:
        doc = Contract()
        doc.feed((DIST / route.strip("/") / "index.html").read_text(encoding="utf8"))
        expected = [] if route == HIRE else [("post", "/api/lead")]
        if route in (PLAN, HIRE):
            expected.append(("post", "/api/quote-request"))
        assert doc.actions == expected, route
    for route in PAGES:
        html = (DIST / route.strip("/") / "index.html").read_text(encoding="utf8")
        # The shared layout must block the first paint even on repeat navigation.
        stylesheet = re.search(r'<link rel="stylesheet" href="(/_astro/global\.[\w-]+\.css)"', html)
        assert stylesheet and stylesheet.start() < html.index("<script"), route
        assert (DIST / stylesheet.group(1).lstrip("/")).is_file()


def invalid_time(page):
    """Exercise the date step without triggering an eligibility request."""
    nxt = page.locator("#btn-next")
    nxt.click()
    for field, value in [("services", "face-painting"), ("kidsCountBucket", "1-10"),
                         ("designStyle", "standard-party"), ("selectedDuration", "120")]:
        page.locator(f'label:has(input[name="{field}"][value="{value}"])').click()
        if field == "kidsCountBucket":
            nxt.click()
            assert page.locator("#field-kidsExact:focus[aria-invalid=true]").count() == 1
            page.locator("#field-kidsExact").fill("8")
        nxt.click()
    nxt.click()
    assert page.locator("#field-eventDate:focus[aria-invalid=true]").count() == 1
    page.locator("#field-eventDate").fill("2099-05-15")
    page.locator("#field-eventTimePreset").select_option("custom")
    page.locator("#field-eventTimeCustom").fill("01:00")
    nxt.click()
    assert page.locator("#field-eventTimeCustom:focus[aria-invalid=true]").count() == 1
    assert page.locator("#eventTime-error").is_visible()
    page.locator("#field-eventTimePreset").select_option("14:00")
    assert not page.locator("#eventTime-error").is_visible()


def exercise(browser, width, height, delayed, reuse=False):
    mobile = width < 768
    context = browser.new_context(viewport={"width": width, "height": height},
                                  is_mobile=mobile, has_touch=mobile, service_workers="block",
                                  reduced_motion="reduce", accept_downloads=False)
    context.set_default_timeout(5000)
    writes = []

    def intercept(route):
        request = route.request
        path = urlsplit(request.url).path
        if request.method != "GET":
            writes.append(request.method)
        elif request.url == ORIGIN + path:
            file = (DIST / path.lstrip("/")).resolve()
            if file.is_dir():
                file /= "index.html"
            if file.is_relative_to(DIST) and file.is_file():
                if delayed and request.resource_type == "script":
                    sleep(0.28)
                return route.fulfill(path=file)
        route.abort()

    context.route("**/*", intercept)
    context.route_web_socket("**/*", lambda socket: socket.close())
    context.add_init_script("""window.shifts = 0;
        new PerformanceObserver(batch => {
          for (const e of batch.getEntries()) if (!e.hadRecentInput) window.shifts += e.value;
        }).observe({type:'layout-shift', buffered:true});""")
    maximum = 0
    page = None
    for route, target in PAGES.items():
        if not reuse or page is None:
            page = context.new_page()
        page.goto(ORIGIN + route)
        page.wait_for_timeout(350)
        maximum = max(maximum, page.evaluate("window.shifts"))
        assert maximum < 0.05, (route, width, maximum)
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), route
        assert page.evaluate("""[...document.images].every(img =>
          +img.getAttribute('width') > 0 && +img.getAttribute('height') > 0 &&
          img.srcset.includes('w,') && img.sizes && img.decoding === 'async' &&
          (img.closest('header') || img.fetchPriority === 'high' || img.loading === 'lazy'))"""), route
        hero = page.locator('main img[fetchpriority="high"]')
        assert hero.count() == int(route in HEROES), route
        if route in HEROES:
            assert hero.evaluate("""img => img.loading === 'eager' && img.naturalWidth &&
                img.currentSrc.endsWith('.avif') && img.src.endsWith('.webp')"""), route
        if target:
            cta = page.locator(f'main a[href="{target}"]').first
            box = cta.bounding_box()
            assert box and box["y"] + box["height"] <= height - (69 if mobile else 0), route
            if mobile:
                sticky = page.locator(f'[data-sticky-actions] a[href="{target}"]')
                assert sticky.is_visible() and sticky.bounding_box()["height"] >= 44
            if target.startswith("#"):
                (sticky if mobile else cta).click()
                field = page.locator(f'{target} input[required]').first
                assert field.bounding_box()["y"] > page.locator("body > header").bounding_box()["height"]
        else:
            assert not page.locator("[data-sticky-actions]").count()
            page.locator("#btn-next").click()
            assert page.locator('#step1-options input[aria-invalid=true]:focus').count() == 1
            assert page.locator("#wizard-validation-error").is_visible()
            page.locator('#step1-options input').first.check()
            assert not page.locator("#wizard-validation-error").is_visible()
            if mobile and not delayed:
                invalid_time(page)
        if not reuse:
            page.close()
    assert not writes
    context.close()
    print(f"PASS 5 routes at {width}x{height} delayed={delayed} reuse={reuse} max CLS={maximum:.4f}")


if __name__ == "__main__":
    contracts()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            channel="msedge" if sys.platform == "win32" else None,
            args=["--disable-background-networking", "--no-pings", "--host-resolver-rules=MAP * ~NOTFOUND"])
        for width, height in [(390, 844), (1440, 900)]:
            for delayed in (False, True):
                exercise(browser, width, height, delayed)
        exercise(browser, 1440, 900, False, reuse=True)
        browser.close()
