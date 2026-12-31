"""Offline V2 layout regression. No production endpoints, real widgets or submits.

Build V2 with PUBLIC_TURNSTILE_SITE_KEY=local-test-only and measurement off.
Run python -B tests/api/mobile-cta-reach.py .astro/mobile-v2 .agent/mobile-check
"""
import asyncio
import json
import re
import sys
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import unquote, urlsplit

from playwright.async_api import async_playwright

SITE = 'https://mobile.example.test'
WIDGET = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
ROUTES = {'home': '/', 'contact': '/contact/', 'hire': '/hire-face-painter-los-angeles/',
          'planner': '/plan-my-party/'}
SCREENS = [(360, 800, 100), (390, 844, 100), (1440, 960, 100), (360, 480, 100),
           (360, 800, 125), (360, 800, 150), (360, 800, 200)]
ROOT = Path(sys.argv[1]).resolve(strict=True)
OUTPUT = Path(sys.argv[2])
OUTPUT.mkdir(parents=True, exist_ok=True)
# Use the site's own CSP compiler for standalone and paired output alike.
POLICY = """import {policyForHtml} from './scripts/compile-csp.mjs';
import {readFileSync} from 'node:fs';
console.log(JSON.stringify(process.argv.slice(1).map(p=>policyForHtml(readFileSync(p,'utf8')))))"""
FRAME = '() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
# Check geometry BEFORE any click helper can scroll an obstructed button into the clear.
PROBE = """el => {
    const box = el.getBoundingClientRect();
    // When text runs across several lines, test all five points on each
    // actual fragment, excluding gaps belonging to the surrounding paragraph.
    const fragments = Array.from(el.getClientRects()).filter(b=>b.width>0);
    const points = fragments.flatMap(b=>[[.5,.5],[.1,.2],[.9,.2],[.1,.8],[.9,.8]].map(([x,y])=>{
        const n = document.elementFromPoint(b.left + x*b.width, b.top + y*b.height);
        return el.contains(n) ? 'ok' : n?.closest('[data-mobile-actions] a')?.innerText || n?.tagName || 'outside';
    }));
    const range = document.createRange();
    range.selectNodeContents(el);
    const v = visualViewport;
    return {points, top:Math.round(box.top), bottom:Math.round(box.bottom),
        fits:box.width>0 && box.height>0 && box.left>=-1 && box.right<=innerWidth+1 &&
          box.top>=v.offsetTop-1 && box.bottom<=v.offsetTop+v.height+1 &&
          el.scrollWidth<=el.clientWidth+1 && el.scrollHeight<=el.clientHeight+1,
        lines:range.getClientRects().length, keyboard:el.tabIndex>=0};
}"""


async def inspect(browser, policies, name, width, height, scale):
    slug = f'{browser.browser_type.name}-{name}-{width}x{height}-{scale}'
    mobile = width < 768
    ctx = await browser.new_context(viewport={'width': width, 'height': height},
                                    is_mobile=mobile, has_touch=mobile, service_workers='block')
    ctx.set_default_timeout(4000)
    failures, hits = [], {}
    report = dict(case=slug, failures=failures, hits=hits, requests=0)
    path = ROUTES[name]

    async def intercept(route):
        req = route.request
        report['requests'] += 1
        if req.method == 'GET' and req.url == WIDGET:
            return await route.fulfill(content_type='application/javascript', body="""
                window.turnstile={render(slot,o){
                    if(o.sitekey!=='local-test-only')throw Error('Unexpected test configuration');
                    slot.dataset.mock='ready';o.callback('synthetic');return 'local';
                }};
            """)
        if req.method == 'GET' and req.url.startswith(SITE + '/'):
            url = unquote(urlsplit(req.url).path)
            if url == '/api/google-reviews':
                return await route.fulfill(json={'reviews': []})
            file = (ROOT / url.lstrip('/')).resolve()
            if url == path:
                return await route.fulfill(path=file / 'index.html', content_type='text/html; charset=utf-8',
                                           headers={'Content-Security-Policy': policies[path]})
            if file.is_relative_to(ROOT) and file.is_file() and file.suffix in {
                    '.js', '.css', '.jpg', '.jpeg', '.png', '.ico', '.webp', '.avif', '.svg', '.woff2'}:
                return await route.fulfill(path=file)
        failures.append('blocked ' + req.method)
        await route.abort()

    async def block_socket(socket):
        failures.append('blocked socket')
        await socket.close()

    await ctx.route('**/*', intercept)
    await ctx.route_web_socket('**/*', block_socket)
    page = await ctx.new_page()
    page.on('pageerror', lambda _: failures.append('runtime error'))
    page.on('console', lambda m: failures.append('console error') if m.type == 'error' else None)

    async def capture(label):
        # Playwright injects an inline "body {}" during WebKit screenshots.
        # Keep the real CSP and zero console-error assertion in both engines.
        if browser.browser_type.name == 'chromium':
            await page.screenshot(path=OUTPUT / f'{slug}-{label}.png')

    async def check_width(label):
        actual = await page.evaluate('document.documentElement.scrollWidth')
        if actual > width:
            failures.append(f'{label} width {actual}/{width}')

    async def probe(label, item, align='center'):
        if align:
            await item.evaluate("(el,block)=>el.scrollIntoView({block,behavior:'instant'})", align)
        metrics = hits[label] = await item.evaluate(PROBE)
        if not metrics['fits'] or not metrics['keyboard'] or set(metrics['points']) != {'ok'}:
            failures.append(label)
        if label.endswith('back') and metrics['lines'] != 1:
            failures.append(label + ' wrapped')
        return metrics

    async def trial(item):
        try:
            if mobile:
                await item.tap(trial=True)
            else:
                await item.click(trial=True)
        except Exception as error:
            failures.append('actionability ' + type(error).__name__)

    async def complete(form, kind):
        guided = kind == 'guided'

        async def advance(step):
            if not guided:
                return
            if step > 1:
                await probe(f'step{step}-back', form.get_by_role('button', name='Back', exact=True))
            nxt = form.get_by_role('button', name='Next', exact=True)
            await probe(f'step{step}-next', nxt)
            await nxt.click()
            await form.locator(f'[data-panel="{step+1}"]').wait_for()
            await check_width('step' + str(step+1))

        await form.locator('[name=eventType]').select_option('birthday-party')
        await form.locator('[name=services][value=face-painting]').check()
        await advance(1)
        await form.locator('[name=eventDate]').fill((date.today() + timedelta(days=80)).isoformat())
        await form.locator('[name=startTime]').select_option('15:00')
        await form.locator('[name=endTime]').select_option('17:00')
        await form.locator('[name=city]').fill('Synthetic')
        await form.locator('[name=zip]').fill('90001')
        await advance(2)
        await form.locator('[name=children]').fill('40')
        await advance(3)
        await form.locator('[name=coverageChoice][value=recommended]').check()
        await advance(4)
        await form.locator('[data-mock=ready]').wait_for(state='attached')
        first = form.locator('[name=firstName]')
        last = form.locator('[name=lastName]')
        await first.fill('Local')
        await first.press('Tab')
        if not await last.evaluate('e=>e===document.activeElement'):
            failures.append(kind + ' tab')
        await last.fill('Test')
        await form.locator('[name=email]').fill('mobile@example.test')
        notes = form.locator('textarea')
        await notes.fill('Synthetic layout check')
        if (width, height, scale) == (360, 800, 100):
            await notes.evaluate('e=>scrollBy(0,e.getBoundingClientRect().bottom-690)')
            await probe(kind + '-before-resize', notes, None)
            await page.set_viewport_size({'width': width, 'height': 480})
            await page.evaluate(FRAME)
            await probe(kind + '-resized', notes, None)
            if not await notes.evaluate('e=>e===document.activeElement'):
                failures.append(kind + ' lost focus')
            await capture(kind + '-resized')
            await page.set_viewport_size({'width': width, 'height': height})
            await page.evaluate(FRAME)
        consent = form.locator('[name=consent]')
        await consent.evaluate("e=>e.scrollIntoView({block:'center',behavior:'instant'})")
        await consent.check()
        if not await form.evaluate('f=>f.checkValidity()'):
            failures.append(kind + ' invalid')
        send = form.get_by_role('button', name='Request my custom quote', exact=True)
        # The 360px failure occurs with the entire button inside the viewport.
        # A taller form or a short viewport may still require normal scrolling.
        if await send.evaluate('e=>e.getBoundingClientRect().bottom<=innerHeight'):
            await probe(kind + '-untouched', send, None)
        elif (width, height, scale) == (360, 800, 100) and kind in ('contact', 'hire'):
            failures.append(kind + ' needs an extra swipe')
        await capture(kind + '-consent')
        await probe(kind + '-submit', send, 'nearest')
        await capture(kind + '-submit')
        if guided:
            await probe(kind + '-back', form.get_by_role('button', name='Back', exact=True))
        await check_width(kind)
        await trial(send)

    try:
        await page.goto(SITE + path)
        await page.evaluate("n => document.documentElement.style.fontSize=n+'%'", scale)
        await page.evaluate(FRAME)
        await capture('initial')
        await check_width('initial')
        nav = page.locator('body > header nav:visible')
        if await nav.evaluate('n=>n.scrollWidth>n.clientWidth'):
            failures.append('horizontal navigation')
        if await nav.get_by_role('link').count() != 7:
            failures.append('missing navigation')
        for i, link in enumerate(await nav.get_by_role('link').all()):
            await probe('nav-' + str(i), link, None)
        await probe('contact-nav', nav.get_by_role('link', name='Contact', exact=True), None)
        await probe('header-text', page.locator('body > header [data-track-event=sms_click]'), None)
        if not await page.locator('body > header img').is_visible():
            failures.append('collapsed logo')
        bar = page.locator('[data-mobile-actions] a:visible')
        expected = ['Text', 'Plan My Party'] if mobile and name != 'planner' else []
        if await bar.all_inner_texts() != expected:
            failures.append('action pair')
        for i, item in enumerate(await bar.all()):
            await probe('bar-' + str(i), item)
            await trial(item)
        links = page.locator('main a[href="/plan-my-party/"], main a[href^="sms:"], '
                             'main a[href="#availability-form"], footer a[href^="sms:"], footer a[href="/plan-my-party/"]')
        if await links.count() < {'home': 6, 'contact': 2, 'hire': 5, 'planner': 2}[name]:
            failures.append('missing actions')
        for i, item in enumerate(await links.all()):
            await probe('link-' + str(i), item)
            await trial(item)
        if name == 'planner':
            await complete(page.locator('form[data-planner]'), 'guided')
            await page.locator('.v2-quick summary').click()
            await complete(page.locator('.v2-quick form'), 'quick')
        elif name != 'home':
            form = page.locator('form[data-intake-v2]')
            await complete(form, name)
            if name == 'contact':
                await form.get_by_role('radio', name='General question').check()
                ask = form.get_by_role('button', name='Send my question', exact=True)
                await probe('general-submit', ask, 'nearest')
                await trial(ask)
                await check_width('general')
    except Exception as error:
        failures.append(type(error).__name__ + ' ' + str(error).splitlines()[0][:120])
        await capture('error')
    finally:
        await ctx.close()
    print(slug, failures or 'PASS', flush=True)
    return report


async def main():
    if not __debug__:
        raise RuntimeError('Run without optimization')
    docs = [ROOT / route.lstrip('/') / 'index.html' for route in ROUTES.values()]
    for doc in docs:
        html = doc.read_text('utf-8')
        assert 'data-cpf-mode="off"' in html
        assert all(key == 'local-test-only' for key in re.findall(r'data-sitekey="([^"]*)"', html))
    compiler = await asyncio.create_subprocess_exec('node', '--input-type=module', '-e', POLICY,
                                                    *map(str, docs), stdout=asyncio.subprocess.PIPE)
    stdout, _ = await compiler.communicate()
    assert compiler.returncode == 0
    policies = dict(zip(ROUTES.values(), json.loads(stdout), strict=True))
    results = []
    semaphore = asyncio.Semaphore(3)
    async with async_playwright() as pw:
        for engine in (pw.chromium, pw.webkit):
            browser = await engine.launch()

            async def visit(name, screen):
                async with semaphore:
                    return await inspect(browser, policies, name, *screen)

            results.extend(await asyncio.gather(*(visit(n, s) for s in SCREENS for n in ROUTES)))
            await browser.close()
    (OUTPUT / 'results.json').write_text(json.dumps(results, indent=2), encoding='utf-8')
    count = sum(bool(row['failures']) for row in results)
    print(f'{len(results)} cases, {count} failed')
    raise SystemExit(1 if count else 0)


asyncio.run(main())
