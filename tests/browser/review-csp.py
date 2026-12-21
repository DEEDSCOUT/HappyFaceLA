"""Run after a Pages preview build and build-headers.mjs. No requests leave Chromium."""

import asyncio
import os
import sys
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
from phase2b_watch import ENFORCE, OBSERVE, PROFILES, contract

DIST = Path(__file__).resolve().parents[2] / "dist"
APEX = "https://happyfacesla.com"
PREVIEW = "https://fixture.happyfacesla.pages.dev"
AVATAR = "https://lh3.googleusercontent.com"
ROUTES = {"/": 3, "/reviews/": 5}
IMAGES = [f"{AVATAR}/synthetic-{i}.svg" for i in range(5)]
CARDS = [
    dict(
        authorName="Fixture", authorPhotoUri=url, rating=5, relativeTime="", text="Test"
    )
    for url in IMAGES
]


async def exercise(browser, policy, path, profile, case):
    host = PREVIEW if case == "preview" else APEX
    expected = ROUTES[path] if case == "populated" else 0
    width, height, scale = PROFILES[profile]
    ctx = await browser.new_context(
        offline=True,
        service_workers="block",
        viewport=dict(width=width, height=height),
        is_mobile=profile == "mobile",
        has_touch=profile == "mobile",
        device_scale_factor=scale,
    )
    seen, errors = [], []
    feed = host + "/api/google-reviews"

    async def serve(route):
        req = route.request
        if req.method != "GET":
            errors.append("unexpected method")
            return await route.abort()
        if req.url == host + path and req.resource_type == "document":
            return await route.fulfill(
                path=DIST / path.strip("/") / "index.html", headers=policy
            )
        if req.url == feed:
            seen.append(feed)
            await asyncio.sleep(0.1)
            return await route.fulfill(
                json={"reviews": CARDS if case != "empty" else []}
            )
        if req.url in IMAGES and req.resource_type == "image":
            seen.append(req.url)
            return await route.fulfill(
                content_type="image/svg+xml",
                body='<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>',
            )
        if req.url.startswith(host + "/_astro/"):
            asset = (DIST / urlsplit(req.url).path[1:]).resolve()
            if asset.is_relative_to(DIST / "_astro") and asset.is_file():
                return await route.fulfill(path=asset)
        # Third-party scripts and unrelated media are never downloaded in CI.
        if req.resource_type == "script":
            return await route.fulfill(
                content_type="application/javascript", body="/* offline */"
            )
        return await route.fulfill(status=204)

    try:
        await ctx.route("**/*", serve)
        await ctx.route_web_socket("**/*", lambda socket: socket.close())
        page = await ctx.new_page()
        page.set_default_timeout(7000)
        page.on(
            "console",
            lambda msg: errors.append("console") if msg.type == "error" else None,
        )
        page.on("pageerror", lambda _: errors.append("runtime"))
        await page.add_init_script("""
            window.policyEvents = [];
            addEventListener("securitypolicyviolation", e => {
                window.policyEvents.push([e.disposition, e.effectiveDirective]);
            });
        """)
        await page.goto(host + path, wait_until="load")
        section = page.locator("[data-google-reviews]")
        assert await section.get_attribute("data-preview-reviews-disabled") == "true"
        cards = section.locator("article")
        photos = cards.locator("img")
        if expected:
            await section.wait_for(state="visible")
            for image in await photos.all():
                await image.scroll_into_view_if_needed()
                # Headless Chromium can reach decode() before a lazy request starts.
                await page.wait_for_function(
                    "img => img.complete && img.naturalWidth === 32",
                    arg=await image.element_handle(),
                    timeout=5000,
                )
                await image.evaluate("img => img.decode()")
            assert await photos.count() == expected
            assert sorted(seen) == sorted([feed, *IMAGES[:expected]])
        else:
            await page.wait_for_timeout(350)
            assert await section.is_hidden()
            assert seen == ([] if case == "preview" else [feed])
        assert await cards.count() == expected
        await page.wait_for_timeout(150)
        events = await page.evaluate("window.policyEvents")
        assert not events and not errors, (case, profile, path, events, errors)
        print(f"PASS {case} {profile} {path} images={expected}")
    finally:
        await ctx.close()


async def run():
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    stage = os.environ["HFLA_CSP_STAGE"]
    assert stage in ("report-only", "enforce")
    _, headers = contract(DIST)
    policy = {k: v for k, v in headers.items() if k in (ENFORCE, OBSERVE)}
    assert (OBSERVE in policy) == (stage == "report-only")
    sources = [
        (words[0], word)
        for value in policy.values()
        for part in value.split(";")
        if (words := part.strip().split())
        for word in words[1:]
        if "googleusercontent.com" in word
    ]
    assert sources == [("img-src", AVATAR)], sources
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(
            channel=os.getenv("HFLA_TEST_BROWSER") or None,
            args=[
                "--disable-background-networking",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        try:
            for path in ROUTES:
                for profile in PROFILES:
                    await exercise(browser, policy, path, profile, "populated")
                await exercise(browser, policy, path, "mobile", "preview")
                await exercise(browser, policy, path, "desktop", "empty")
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
