"""Check both shortcuts on first paint, with no helper scroll or external requests.

Use the same synthetic V2 output as mobile-cta-reach.py:
python -B tests/api/mobile-entry-actions.py .astro/mobile-v2 .agent/mobile-entry
"""
import asyncio
import json
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

from playwright.async_api import async_playwright

ROOT = Path(sys.argv[1]).resolve(strict=True)
OUT = Path(sys.argv[2])
ORIGIN = 'https://entry.example.test'
ROUTES = ('/contact/', '/hire-face-painter-los-angeles/')
SCREENS = [(360, 480, 100), (390, 500, 100)] + [
    (w, h, font) for w, h in [(360, 800), (390, 844)] for font in (100, 125, 150, 200)
]
WIDGET = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
CAPTURE = """() => {
    window.taps = [];
    addEventListener('click', event => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const a = event.target.closest('[data-mobile-actions] a');
        window.taps.push(event.isTrusted && event.defaultPrevented && a?.innerText);
    }, true);
}"""
POINTS = """el => {
    const b = el.getBoundingClientRect();
    const points = [[.5,.5],[.1,.2],[.9,.2],[.1,.8],[.9,.8]].map(([x,y]) =>
        el.contains(document.elementFromPoint(b.x + x*b.width, b.y + y*b.height)));
    return {center:[b.x+b.width/2,b.y+b.height/2], points, ready:points.every(Boolean) &&
        el.tabIndex>=0 && b.left>=0 && b.right<=innerWidth && b.top>=0 && b.bottom<=innerHeight &&
        b.height>=44 && b.width>=44 && el.scrollWidth<=el.clientWidth+1 && el.scrollHeight<=el.clientHeight+1};
}"""


def policy(path):
    html = path.read_text('utf-8')
    if 'data-cpf-mode="off"' not in html or re.findall(r'data-sitekey="([^"]*)"', html) != ['local-test-only']:
        raise ValueError('Expected the offline V2 test build')
    return subprocess.check_output([
        'node', '--input-type=module', '-e',
        "import {policyForHtml} from './scripts/compile-csp.mjs';"
        "import {readFileSync} from 'node:fs';console.log(policyForHtml(readFileSync(process.argv[1],'utf8')))",
        str(path)
    ], text=True).strip()


async def inspect(browser, path, csp, width, height, scale):
    name = f'{browser.browser_type.name}-{path.split("/")[1].split("-")[0]}-{width}x{height}-{scale}'
    ctx = await browser.new_context(viewport={'width': width, 'height': height}, is_mobile=True,
                                    has_touch=True, service_workers='block')
    ctx.set_default_timeout(4000)
    faults = []
    result = dict(case=name, faults=faults)

    async def respond(route):
        req = route.request
        if req.method == 'GET' and req.url == WIDGET:
            return await route.fulfill(content_type='application/javascript', body="""
                window.turnstile={render(slot,options){options.callback('synthetic');return 'local'}};
            """)
        if req.method == 'GET' and req.url.startswith(ORIGIN + '/'):
            url = urlsplit(req.url).path
            if url == path:
                return await route.fulfill(path=ROOT / url[1:] / 'index.html',
                                           content_type='text/html; charset=utf-8',
                                           headers={'Content-Security-Policy': csp})
            file = (ROOT / url[1:]).resolve()
            if file.is_relative_to(ROOT) and file.is_file() and file.suffix in (
                    '.js', '.css', '.jpg', '.jpeg', '.png', '.ico', '.webp', '.svg', '.woff2'):
                return await route.fulfill(path=file)
        faults.append('blocked ' + req.method)
        await route.abort()

    async def reject(socket):
        faults.append('blocked socket')
        await socket.close()

    await ctx.route('**/*', respond)
    await ctx.route_web_socket('**/*', reject)
    await ctx.add_init_script('(' + CAPTURE + ')()')
    page = await ctx.new_page()
    page.on('pageerror', lambda _: faults.append('runtime'))
    page.on('console', lambda msg: faults.append('console') if msg.type == 'error' else None)
    try:
        await page.goto(ORIGIN + path)
        await page.evaluate("n=>document.documentElement.style.fontSize=n+'%'", scale)
        await page.evaluate('() => new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
        if browser.browser_type.name == 'chromium':
            await page.screenshot(path=OUT / (name + '.png'))
        if not await page.locator('body > header img').evaluate("""img=>{
            const b=img.getBoundingClientRect();
            return img.complete && img.naturalWidth>0 && b.width>0 && b.left>=0 && b.right<=innerWidth &&
                b.top>=0 && b.bottom<=innerHeight && document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)===img;
        }"""):
            faults.append('logo')
        actions = page.locator('[data-mobile-actions] a')
        if await actions.all_inner_texts() != ['Text', 'Plan My Party']:
            raise AssertionError('missing action')
        sms = await page.locator('body > header a[href^="sms:"]').get_attribute('href')
        for i, key, label, href in [(0, 'sticky-text', 'Text', sms), (1, 'sticky-plan', 'Plan My Party', '/plan-my-party/')]:
            action = actions.nth(i)
            if await action.get_attribute('href') != href:
                faults.append(key + '-destination')
            data = result[key] = await action.evaluate(POINTS)
            if not data['ready']:
                faults.extend([key, key + '-not-tappable'])
                continue
            await page.evaluate('window.taps.length=0')
            await page.touchscreen.tap(*data['center'])
            if await page.evaluate('window.taps') != [label]:
                faults.append(key + '-not-tappable')
            await action.evaluate('a=>a.focus({preventScroll:true})')
            await page.keyboard.press('Enter')
            if await page.evaluate('window.taps') != [label, label]:
                faults.append(key + '-keyboard')
        if page.url != ORIGIN + path or await page.evaluate('!!(scrollX || scrollY)'):
            faults.append('moved')
    except Exception as error:
        faults.append(type(error).__name__ + ' ' + str(error).splitlines()[0][:100])
    finally:
        await ctx.close()
    print(name, faults or 'PASS', flush=True)
    return result


async def main():
    OUT.mkdir(parents=True, exist_ok=True)
    policies = {p: policy(ROOT / p[1:] / 'index.html') for p in ROUTES}
    results = []
    limit = asyncio.Semaphore(3)
    async with async_playwright() as pw:
        for engine in (pw.chromium, pw.webkit):
            browser = await engine.launch()

            async def run(path, screen):
                async with limit:
                    return await inspect(browser, path, policies[path], *screen)

            results.extend(await asyncio.gather(*(run(p, s) for p in ROUTES for s in SCREENS)))
            await browser.close()
    (OUT / 'results.json').write_text(json.dumps(results, indent=2), encoding='utf-8')
    count = sum(bool(r['faults']) for r in results)
    print(f'{len(results)} cases, {count} failed')
    raise SystemExit(1 if count or len(results) != 40 else 0)


asyncio.run(main())
