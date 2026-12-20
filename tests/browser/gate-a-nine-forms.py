"""After npm run build, run python -B tests/browser/gate-a-nine-forms.py.

Requires Python Playwright, Chromium (Edge on Windows) and Node 25. Every HTTP
resource is intercepted. Only local build files and in-memory handlers can reply.
"""

import asyncio
from datetime import date, timedelta
import json
import os
from pathlib import Path
from shutil import which
from subprocess import run
import sys
from urllib.parse import unquote_plus, urlsplit

from playwright.async_api import async_playwright

ROOT = Path(__file__).resolve().parents[2]
DIST = ROOT / "dist"
ORIGIN = "https://forms.invalid"
WIDGET = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
MOCK = """window.turnstile = {
  render(element, options) {
    if (element.closest('[inert]') || options.appearance !== 'interaction-only') throw Error('unusable');
    setTimeout(() => options.callback(options.action + '.synthetic-token'), 1);
    return 'mock';
  },
  remove() {}
};"""
PLAN, HIRE = "/plan-my-party/", "/hire-face-painter-los-angeles/"
LEAD, QUOTE, ESTIMATE = "/api/lead", "/api/quote-request", "/api/booking-eligibility"
PAGES = (
    PLAN, HIRE, "/contact/", "/corporate-event-face-painting-los-angeles/",
    "/kids-birthday-party-entertainment-los-angeles/", "/packages/", "/pricing/",
    "/school-festival-face-painting-los-angeles/", "/soccer-fan-face-painting-los-angeles/",
)
DAY = (date.today() + timedelta(days=45)).isoformat()
EMAIL = "synthetic" + chr(64) + "example.invalid"
PHONE = "".join(("202", "555", "01", "08"))
FIELDS = {
    "first_name": "Synthetic", "last_name": "FormFixture", "name": "Synthetic FormFixture",
    "parent_name": "Synthetic FormFixture", "firstName": "Synthetic", "lastName": "FormFixture",
    "phone": PHONE, "email": EMAIL, "eventDate": DAY, "event_date": DAY,
    "event_city": "FixtureCity", "eventCity": "FixtureCity", "event_start_time": "14:00",
    "event_type": "FixtureEvent", "estimated_guest_count": "12", "estimated_kids": "12",
    "estimatedKids": "12", "organization_venue_name": "FixtureVenue", "painting_window": "2-4pm",
}


def handler(payload=None):
    result = run(
        [which("node"), "--permission", "--allow-fs-read=.", "tests/browser/gate-a-nine-forms.mjs"]
        + ([] if payload else ["--checkout"]),
        cwd=ROOT, env={"SystemRoot": os.environ["SystemRoot"]} if sys.platform == "win32" else {},
        input=json.dumps(payload).encode(), capture_output=True, timeout=10,
    )
    assert result.returncode == 0, "isolated handler verification"
    return json.loads(result.stdout) if payload else None


async def reach_contact_step(page):
    for name, value in [
        ("eventType", "birthday-party"), ("services", "face-painting"),
        ("kidsCountBucket", "1-10"), ("designStyle", "standard-party"), ("selectedDuration", "120"),
    ]:
        await page.locator(f'label:has(input[name="{name}"][value="{value}"])').tap()
        if name == "kidsCountBucket":
            await page.locator("#field-kidsExact").fill("8")
        await page.locator("#btn-next").tap()
    await page.locator("#field-eventDate").fill(DAY)
    await page.locator("#field-eventTimePreset").select_option("14:00")
    await page.locator("#field-eventCity").fill(FIELDS["eventCity"])
    await page.locator("#field-travelBand").select_option("0")
    await page.locator("#btn-next").tap()
    await page.locator(".wizard-step7-cta:visible").tap()


async def exercise(browser, source, mode):
    native = mode in ("off", "pending")
    wizard = source == PLAN and mode in ("ready", "slow")
    endpoint = QUOTE if wizard or source == HIRE else LEAD
    expected = ([ESTIMATE] if wizard else []) + [endpoint]
    context = await browser.new_context(
        viewport={"width": 390, "height": 844}, device_scale_factor=2, is_mobile=True,
        has_touch=True, java_script_enabled=mode != "off", service_workers="block", accept_downloads=False,
    )
    context.set_default_timeout(6000)
    release = asyncio.Event()
    if mode not in ("pending", "resume", "slow"):
        release.set()
    posts, violations, held = [], [], []
    widgets = []
    # Test the full script policy in enforcing mode even during observation.
    csp = next(line.split(": ", 1)[1] for line in (DIST / "_headers").read_text().splitlines()
               if line.strip().startswith("Content-Security-Policy") and "script-src " in line)

    def check_url(url):
        decoded = unquote_plus(url).lower()
        if any(marker in decoded for marker in ("synthetic", "formfixture", "fixturecity", PHONE, "example.invalid")):
            violations.append("field in URL")

    async def intercept(route):
        req = route.request
        url = urlsplit(req.url)
        check_url(req.url)
        if req.url == WIDGET and req.method == "GET":
            widgets.append(True)
            if mode == "blocked" and len(widgets) == 1:
                return await route.abort()
            return await route.fulfill(content_type="application/javascript", body=MOCK)
        if req.url != ORIGIN + url.path:
            if req.is_navigation_request() or req.method != "GET" or req.url.startswith(ORIGIN + "/api/"):
                violations.append("unexpected destination or query")
            return await route.abort()
        if req.method == "GET" and not url.path.startswith("/api/"):
            if req.is_navigation_request() and url.path != source:
                violations.append("unexpected navigation")
                return await route.abort()
            file = (DIST / url.path.lstrip("/")).resolve()
            if file.is_dir():
                file /= "index.html"
            if file.is_relative_to(DIST) and file.is_file():
                if req.resource_type == "script" and not release.is_set():
                    held.append(True)
                    await release.wait()
                    if mode == "pending":
                        return await route.abort()
                return await route.fulfill(path=file, headers={"Content-Security-Policy": csp})
            return await route.abort()
        if req.method != "POST" or url.path not in expected:
            violations.append("unexpected method or endpoint")
            return await route.abort()
        posts.append(url.path)
        if mode == "pending":
            release.set()  # Only release delayed modules after the browser chose the native POST.
        headers = {k: v for k, v in (await req.all_headers()).items()
                   if k in ("origin", "content-type", "sec-fetch-site", "content-encoding")}
        mime = "application/x-www-form-urlencoded" if native else "application/json"
        if req.is_navigation_request() != native or not headers.get("content-type", "").startswith(mime):
            violations.append("wrong submission mode")
            return await route.abort()
        if url.path != ESTIMATE and EMAIL not in unquote_plus(req.post_data or ""):
            violations.append("missing fixture in POST body")
            return await route.abort()
        try:
            reply = handler(dict(source=source, path=url.path, headers=headers, body=req.post_data))
        except Exception:
            violations.append("handler did not confirm receipt")
            return await route.abort()
        return await route.fulfill(status=reply["status"], content_type=reply["contentType"], body=reply["text"])

    await context.route("**/*", intercept)
    await context.route_web_socket("**/*", lambda socket: socket.close())
    page = await context.new_page()
    page.on("framenavigated", lambda frame: check_url(frame.url))
    page.on("pageerror", lambda _: violations.append("script error"))
    if wizard:
        await page.add_init_script("""window.cls = 0;
          new PerformanceObserver(list => {
            for (const e of list.getEntries()) if (!e.hadRecentInput) window.cls += e.value;
          }).observe({type: 'layout-shift', buffered: true})""")
    try:
        await page.goto(ORIGIN + source, wait_until="commit" if not release.is_set() else "load")
        if source == PLAN:
            await page.locator("#wizard-quote-form").wait_for(state="attached")
        if mode == "slow":
            await asyncio.sleep(0.28)
            release.set()
            await page.wait_for_load_state("load")
        forms = page.locator("form")
        actions = [LEAD, QUOTE] if source == PLAN else [endpoint]
        assert await forms.count() == len(actions), "form count"
        for index, action in enumerate(actions):
            form = forms.nth(index)
            assert await form.get_attribute("method") == "post", "explicit POST"
            assert await form.get_attribute("action") == action, "explicit action"
            assert not await form.locator("[formmethod], [formaction]").count(), "submit override"
        if wizard:
            await asyncio.sleep(1.5)
            assert await page.evaluate("window.cls") == 0, "planner layout shift"
            await reach_contact_step(page)
        elif source == PLAN:
            await page.locator("#planner-quick-quote summary").tap()
            assert await page.locator("#hfla-wizard").is_hidden(), "simultaneous modes"
        form = page.locator("form:visible")
        await form.first.wait_for()
        assert await form.count() == 1 and await form.get_attribute("action") == endpoint, "visible form"
        for field in await form.locator("[required]").all():
            name = await field.get_attribute("name")
            if await field.get_attribute("type") == "checkbox":
                await field.check()
            elif await field.locator("option").count():
                value = "email" if wizard else await field.locator('option:not([value=""])').first.get_attribute("value")
                await field.select_option(value)
            else:
                await field.fill(FIELDS[name])
        if mode == "resume":
            release.set()  # The planner must not replace input already entered in the fallback.
            await page.wait_for_load_state("load")
            assert await form.locator('[name="email"]').input_value() == EMAIL, "lost in-progress entry"
            assert await page.locator("#hfla-wizard").is_hidden(), "planner replaced fallback"
        if mode in ("pending", "resume", "slow"):
            assert held, "delay did not intercept scripts"
        assert not widgets, "widget fetched before valid submit"
        await form.locator('button[type="submit"]').tap()
        if mode == "blocked":
            await form.locator('[data-turnstile-status]:has-text("Verification failed")').wait_for()
            assert not posts and await form.locator('[name="email"]').input_value() == EMAIL
            await form.locator('button[type="submit"]').tap()
        if native:
            await page.get_by_role("heading", name="Verification required", exact=True).wait_for()
        else:
            await page.locator(
                "[data-form-success]:visible, [data-hire-face-painter-success]:visible, #wizard-confirm-reference:visible"
            ).wait_for()
        assert page.url == ORIGIN + (endpoint if native else source), "unexpected final URL"
        assert posts == expected, "unexpected POST count or order"
        assert len(widgets) == (0 if native else 2 if mode == "blocked" else 1)
        assert not violations, violations[0] if violations else ""
    except Exception as exc:
        # Playwright exceptions can contain the entered values or a complete URL.
        reason = violations[0] if violations else type(exc).__name__
        if not violations and isinstance(exc, AssertionError):
            reason = str(exc)
        raise RuntimeError(f"{source} {mode} {reason}") from None
    finally:
        release.set()
        await context.close()


async def main():
    handler()
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            channel="msedge" if sys.platform == "win32" else None,
            args=["--disable-background-networking", "--no-pings", "--host-resolver-rules=MAP * ~NOTFOUND"],
        )
        try:
            for mode in ("off", "pending", "ready"):
                for source in PAGES:
                    await exercise(browser, source, mode)
                print(f"PASS {mode} on all nine routes", flush=True)
            for mode in ("slow", "resume"):
                await exercise(browser, PLAN, mode)
            await exercise(browser, "/contact/", "blocked")
        finally:
            await browser.close()
    print("PASS 30 isolated submissions, verified retry, native denial, no field URLs, zero initial planner CLS, Checkout 503")


if __name__ == "__main__":
    asyncio.run(main())
