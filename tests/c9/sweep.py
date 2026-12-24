"""C9 — audit a compiled site through a GET-only loopback proxy. No response fixtures here.

python -B tests/c9/sweep.py --origin http://127.0.0.1:PORT --out report.json [--dist dist]
"""
import argparse
import asyncio
import json
import os
from pathlib import Path
import re
import socket
from urllib.parse import urlsplit

from playwright.async_api import async_playwright

SIZES = ((1300, 900), (390, 844))
BALLOON = '/balloon-twisting-los-angeles/'
REVIEWS = '/api/google-reviews'
LIMITS = {'/': 3, '/reviews/': 5}
CHANNELS = ('pageErrors', 'consoleErrors', 'httpFailures', 'networkFailures',
            'cspViolations', 'passiveStarts', 'externalRequests', 'blockedRequests')


def loopback(value):
    if not re.fullmatch(r'http://127\.0\.0\.1:[1-9][0-9]{0,4}', value) or not 0 < int(value.rsplit(':', 1)[1]) <= 65535:
        raise argparse.ArgumentTypeError('expected http://127.0.0.1:PORT')
    return value.removesuffix(':80')


def manifest(dist):
    paths = {}
    for file in dist.rglob('*.html'):
        route = '/' + re.sub(r'(^|/)index\.html$', r'\1', file.relative_to(dist).as_posix())
        if route in paths or not re.fullmatch(r'/[a-z0-9/-]*(?:\.html)?', route):
            raise ValueError('invalid-route')
        paths[route] = file
    if len(paths) != 32 or not {*LIMITS, BALLOON, '/404.html', '/plan-my-party/'} <= paths.keys():
        raise ValueError('incomplete-manifest')

    policies = {}
    route = None
    for row in (dist / '_headers').read_text(encoding='ascii').splitlines():
        if row.startswith('/'):
            route = row
        if row.lstrip().lower().startswith('content-security-policy:'):
            policy = row.split(': ', 1)[1]
            if not route or not policy or route in policies:
                raise ValueError('duplicate-or-empty-csp')
            policies[route] = policy
    if '/404' in policies:
        paths['/404'] = paths.pop('/404.html')
        if policies.pop('/404.html', policies['/404']) != policies['/404']:
            raise ValueError('404-csp-drift')
    if paths.keys() != policies.keys():
        raise ValueError('csp-manifest')
    return [(path, paths[path], policies[path]) for path in sorted(paths)]


INIT = """
(() => {
  const state = {cls: 0, measured: false};
  let first, last, score;
  function shifts(entries) {
    for (const e of entries) {
      if (e.hadRecentInput) continue;
      if (last == null || e.startTime - last >= 1000 || e.startTime - first >= 5000) {
        first = e.startTime;
        score = 0;
      }
      last = e.startTime;
      state.cls = Math.max(state.cls, score += e.value);
    }
  }
  const observer = new PerformanceObserver(list => shifts(list.getEntries()));
  observer.observe({type: 'layout-shift', buffered: true});
  document.addEventListener('securitypolicyviolation', e => __c9Signal('cspViolations', e.effectiveDirective));

  // Count intent before the normal consent filter. Forward untouched to the real frozen API.
  Object.defineProperty(window, 'hflaMeasure', {configurable: true, set(api) {
    const measured = Object.freeze({...api, event(...args) {
      if (/_start$/.test(args[0])) __c9Signal('passiveStarts');
      return api.event(...args);
    }});
    Object.defineProperty(window, 'hflaMeasure', {value: measured, configurable: true, writable: true});
    state.measured = true;
  }});
  window.__c9State = () => {
    shifts(observer.takeRecords());
    return {...state, clsSupported: PerformanceObserver.supportedEntryTypes.includes('layout-shift')};
  };
})();
"""

SCROLL = """
async () => {
  await document.fonts.ready;
  const initial = __c9State().cls;
  let steps = 0;
  while (scrollY + innerHeight + 1 < document.documentElement.scrollHeight && steps < 300) {
    scrollBy({top: innerHeight * 0.85, behavior: 'instant'});
    steps++;
    await new Promise(r => setTimeout(r, 65));
  }
  return {initialCls: initial, scrollSteps: steps};
}
"""

SNAPSHOT = """
({initials, maps}) => {
  const all = sel => [...document.querySelectorAll(sel)];
  const visible = el => !!el?.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
  const images = [...document.images].filter(visible);
  const nonlocal = url => url && new URL(url, location.href).origin !== location.origin;
  const sections = all('[data-google-reviews]');
  const cards = all('[data-google-reviews-list] article');
  const link = document.querySelector('[data-google-reviews-link]');
  const avatarOK = (card, i) => {
    const spans = card.querySelectorAll('span[data-google-review-avatar][aria-hidden=true]');
    const rect = spans[0]?.getBoundingClientRect();
    return visible(card) && spans.length === 1 && visible(spans[0]) && rect.width === 32 && rect.height === 32
      && spans[0].textContent.trim() === initials[i] && !!card.querySelector('blockquote')?.innerText.trim();
  };
  return {...__c9State(), bottom: scrollY + innerHeight + 1 >= document.documentElement.scrollHeight,
    images: images.length, brokenImages: images.filter(i => !i.complete || !i.naturalWidth).length,
    lazyImages: images.filter(i => i.loading === 'lazy').length,
    unsafeSources: all('[src]').filter(i => nonlocal(i.getAttribute('src')) || nonlocal(i.currentSrc)).length
      + all('[srcset]').filter(i => /(?:^|[\\s,])(?:[a-z]+:|\\/\\/)/i.test(i.srcset)).length,
    reviewSections: sections.length, reviewCards: cards.length, reviewImages: all('[data-google-reviews] img').length,
    reviewsOK: sections.every(visible) && cards.every(avatarOK)
      && (!sections.length || (visible(link) && link.href === maps
        && !!document.querySelector('[data-google-reviews-rating]')?.innerText.trim()))};
}
"""


def review_fixture(payload):
    maps = payload['googleMapsUri']
    reviews = payload['reviews']
    if not re.match(r'^https://(?:maps\.google\.com/|www\.google\.com/maps(?:/|\?|$))', maps) or len(reviews) != 5:
        raise ValueError('review-fixture')
    photos = (urlsplit(r['authorPhotoUri']) for r in reviews)
    if not all(p.scheme == 'https' and p.hostname not in (None, 'localhost', '127.0.0.1', '::1') for p in photos):
        raise ValueError('missing-external-photos')
    return dict(initials=[(r['authorName'].strip()[:1] or '?').upper() for r in reviews], maps=maps)


async def exercise(browser, origin, route, size, release):
    path, file, policy = route
    width, height = size
    case = dict(path=path, viewport=list(size), errors=[], diagnostics=[], requests=0, **dict.fromkeys(CHANNELS, 0))
    pending, feeds = set(), []
    context = None
    phase = 'context'

    def issue(channel, detail=''):
        case[channel] += 1
        if case[channel] <= 8 or (phase == 'teardown' and len(case['diagnostics']) < 80):
            case['diagnostics'].append([phase, channel, detail])

    def signal(_, channel, directive=''):
        if channel in ('passiveStarts', 'cspViolations'):
            issue(channel, directive if re.fullmatch('[a-z-]{0,40}', directive) else 'other')

    def source(req):
        if not req.url.startswith(origin + '/'):
            return 'external-' + req.resource_type
        resource = urlsplit(req.url).path
        if resource in (path, REVIEWS) or re.fullmatch(r'/(?:images/|_astro/|favicon)[a-zA-Z0-9._/-]+', resource):
            return resource
        return req.resource_type

    def request(req):
        pending.add(req)
        case['requests'] += 1
        if not req.url.startswith(origin + '/'):
            issue('externalRequests', req.resource_type)

    async def gate(route):
        req = route.request
        if req.method != 'GET' or not req.url.startswith(origin + '/') or (
                req.url.startswith(origin + '/api/') and req.url != origin + REVIEWS):
            issue('blockedRequests', source(req))
            await route.abort('blockedbyclient')
        else:
            await route.continue_()

    async def socket_gate(ws):
        if not ws.url.startswith(origin.replace('http:', 'ws:') + '/'):
            issue('externalRequests', 'websocket')
        issue('blockedRequests', 'websocket')
        await ws.close()

    def response(res):
        if res.status >= 400:
            issue('httpFailures', [res.status, source(res.request)])
        if res.url == origin + REVIEWS:
            feeds.append(res)

    def failed(req):
        pending.discard(req)
        reason = req.failure or ''
        issue('networkFailures', [reason if re.fullmatch('net::ERR_[A-Z0-9_]+', reason) else 'failed', source(req)])

    def check(condition, label):
        if not condition:
            case['errors'].append(label)

    try:
        context = await browser.new_context(viewport=dict(width=width, height=height), has_touch=width < 768,
                                            is_mobile=width < 768, service_workers='block', accept_downloads=False)
        context.on('request', request)
        context.on('requestfinished', lambda req: pending.discard(req))
        context.on('requestfailed', failed)
        context.on('response', response)
        context.on('weberror', lambda _: issue('pageErrors'))
        context.on('console', lambda msg: issue('consoleErrors', msg.location.get('lineNumber'))
                   if msg.type == 'error' else None)
        await context.route('**/*', gate)
        await context.route_web_socket('**/*', socket_gate)
        await context.expose_binding('__c9Signal', signal)
        await context.add_init_script(INIT)
        page = await context.new_page()
        phase = 'navigate'
        doc = await page.goto(origin + path, timeout=45000)
        allowed = [origin + path] + ([origin + '/404'] if path == '/404.html' else [])
        case.update(status=doc.status, htmlMatch=await doc.body() == file.read_bytes(),
                    cspMatch=await doc.header_values('content-security-policy') == [policy],
                    releaseMatch=await doc.header_values('x-hfla-release') == [release])
        check(case['releaseMatch'], 'release-drift')
        check(doc.url in allowed and doc.status == 200, 'document')
        check(case['htmlMatch'], 'html-drift')
        check(case['cspMatch'], 'csp-drift')

        phase = 'initial'
        await page.wait_for_timeout(650)
        phase = 'scroll'
        case.update(await page.evaluate(SCROLL))
        phase = 'settle'
        for _ in range(60):
            await page.wait_for_timeout(350)
            if not pending:
                break
        phase = 'review-fixture'
        fixture = dict(initials=[], maps=None)
        case['reviewResponses'] = len(feeds)
        if feeds:
            try:
                check(feeds[0].status == 200, 'review-status')
                fixture = review_fixture(await feeds[0].json())
            except Exception:
                check(False, 'review-fixture')
        case['fixtureExternalPhotos'] = len(fixture['initials'])

        phase = 'snapshot'
        case.update(await page.evaluate(SNAPSHOT, fixture))
        check(page.url in allowed, 'navigation')
        check(case['bottom'] and not case['brokenImages'], 'lazy-content')
        check(path != BALLOON or (case['scrollSteps'] and case['lazyImages']), 'balloon-gallery')
        check(case['clsSupported'] and case['cls'] <= 0.10, 'cls')
        check(case['measured'] or path == '/booking-confirmed/', 'measurement-probe')
        check(not case['unsafeSources'] and not case['reviewImages'], 'unsafe-image')
        expected = LIMITS.get(path, 0)
        check(len(feeds) == case['reviewSections'] == int(bool(expected)), 'review-count')
        check(case['reviewsOK'] and case['reviewCards'] == expected, 'review-content')
        phase = 'teardown'
        await page.goto('about:blank', timeout=5000)  # flush pagehide with event listeners still attached
    except Exception as exc:
        check(False, phase + '-' + type(exc).__name__)
    finally:
        phase = 'teardown'
        if context:
            try:
                await context.close()
            except Exception as exc:
                check(False, 'close-' + type(exc).__name__)
        case['unfinishedRequests'] = len(pending)
        check(not pending, 'unfinished-requests')
        case['ok'] = not case['errors'] and not any(case[k] for k in CHANNELS)
    return case


async def sweep(args, report):
    routes = manifest(args.dist)
    release = json.loads((args.dist / 'build-manifest.json').read_bytes())['gitCommit']
    if not re.fullmatch('[a-f0-9]{40}',release):
        raise ValueError('invalid-release')
    safe = {'USERPROFILE', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'APPDATA',
            'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'HOMEPATH', 'HOMEDRIVE', 'TEMP', 'TMP',
            'TMPDIR', 'HOME', 'LANG', 'SYSTEMDRIVE', 'PLAYWRIGHT_BROWSERS_PATH'}
    for name in list(os.environ):
        if name.upper() not in safe:
            del os.environ[name]

    # Chromium can follow redirects without calling the route handler again. Fail closed at
    # the network layer as well. Only this port can bypass a bound, non-listening proxy.
    with socket.socket() as sink:
        sink.bind(('127.0.0.1', 0))
        flags = ['--disable-background-networking', '--disable-component-update', '--disable-sync',
                 '--disable-extensions', '--no-pings', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
                 '--proxy-server=http://127.0.0.1:' + str(sink.getsockname()[1]),
                 '--proxy-bypass-list=<-loopback>;http://127.0.0.1:' + str(urlsplit(args.origin).port or 80)]
        async with async_playwright() as pw:
            channel = None if Path(pw.chromium.executable_path).exists() else 'msedge'
            browser = await pw.chromium.launch(channel=channel, args=flags)
            report.update(browser=browser.version, routes=len(routes))
            queue = iter((route, size) for route in routes for size in SIZES)

            async def worker():
                for route, size in queue:
                    report['cases'].append(await exercise(browser, args.origin, route, size, release))

            try:
                await asyncio.gather(*(worker() for _ in range(args.workers)))
            finally:
                await browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--origin', required=True, type=loopback)
    parser.add_argument('--dist', default=Path('dist'), type=Path)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--workers', type=int, default=4, choices=range(1, 7))
    args = parser.parse_args()
    report = dict(cases=[], workers=args.workers)
    try:
        asyncio.run(sweep(args, report))
    except Exception as exc:
        report['error'] = type(exc).__name__
    cases = report['cases']
    cases.sort(key=lambda c: (c['path'], c['viewport']))
    report['totals'] = {k: sum(c[k] for c in cases) for k in CHANNELS}
    report['maxCls'] = max((c['cls'] for c in cases if 'cls' in c), default=None)
    report['ok'] = 'error' not in report and len(cases) == 66 and all(c['ok'] for c in cases)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, indent=2) + '\n', encoding='utf8')
    print(json.dumps({**report, 'cases': len(cases), 'failed': sum(not c['ok'] for c in cases)}))
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
