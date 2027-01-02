"""Replay both B09 URL challenges against compiled V2, entirely offline.

Run python -B tests/api/address_isolation.py after the production-mode fixture
build. Add --preview for a copied production binding on a Pages preview build.
Only an inert observer may replace the optional script. Nothing is forwarded.
"""
import argparse
from collections import Counter
import json
import socket
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright
from planner_parent import (GRANTED, MIME, ORIGIN, PLANNER, ROOT, approved_file,
                            destination, require, wait_javascript)
from c9consent.offline import offline_policy
from c9consent import production

SIZES = ((1440, 960), (390, 844), (360, 800))
S = 'service=painting'
A = 'gclid=TEST-Current'
T = A + '&' + S
ENTRY = (
    ('clean', [T], True),
    ('echo', [A + '&filters[region]=TEST-Current&' + S], False),
    ('reverse', [S + '&filters[region]=TEST-Current&' + A], False),
    ('embedded', [T + '&preview=x-test-current'], False),
    ('fragment', [T + '#TEST-Current'], False),
    ('harmless', [A + '&filters[region]=east&' + S], True),
    ('encoded', [T + '&filters[region]=%54%45%53%54%2DCurrent'], False),
)
SAVED = (
    ('clean', [T, S + '&filter=west'], True),
    ('retained', [T, S + '&filter=TEST-Current'], False),
    ('conflicting', [T, 'utm[source][network]=reddit&' + S + '&filter=TEST-Current'], False),
    ('overwritten', ['gclid=TEST-First&' + S, 'gbraid=TEST-Current&' + S,
                     'gclid=TEST-Third&' + S + '&filter=TEST-Current'], False),
    ('encoded-fragment', [T + '#%54EST-Current'], False),
    ('unicode', [T + '#%54EST-Current%CC%87'], False),
    ('clean-unicode', [T + '#%54EST-Ad%CC%87'], True),
)
PREVIEWS = ('https://abcdef12.happyfacesla.pages.dev', 'https://happyfacesla.pages.dev',
            'https://event-platform-preview.happyfacesla.pages.dev', 'https://staging.happyfacesla.com',
            'https://abcdef12.hfla-staging-preview.pages.dev', ORIGIN + '.example.test', ORIGIN + ':8443')
WIDGET = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
OBSERVER = """window.__cleanRead = [location.href,document.referrer].every(value =>
    !/test-(current|first|third)/i.test(decodeURIComponent(value)));"""
SNAPSHOT = """queue => {
    const commands=Array.from(window[queue] || [], row=>Array.from(row));
    return {
        reads:window.__cleanRead, configs:commands.filter(c=>c[0]==='config').map(c=>c[1]),
        private:/test-(current|first|third)/i.test(JSON.stringify(commands)),
        events:commands.filter(c=>c[0]==='event').map(c=>c[1]),
        online:navigator.onLine, blocked:window.__policyViolation,
        service:new URL(location.href).searchParams.get('service'),
        form:!!document.querySelector('form[data-planner]')?.getClientRects().length
    };
}"""


def exercise(browser, target, view, origin, queries, safe, preselected=False, gpc=False):
    width, height = view
    ctx = browser.new_context(offline=True, service_workers='block', accept_downloads=False,
                              viewport=dict(width=width, height=height), is_mobile=width < 768, has_touch=width < 768)
    ctx.set_default_timeout(5000)
    counts, issues = Counter(), []
    data = (ROOT / 'dist/plan-my-party/index.html').read_bytes()
    policy = offline_policy(PLANNER)

    def intercept(route):
        req = route.request
        try:
            require(req.method == 'GET', 'unexpected-method')
            if req.is_navigation_request():
                address = urlsplit(req.url)
                require(address.scheme + '://' + address.netloc == origin and address.path == PLANNER, 'document')
                return route.fulfill(body=data, content_type=MIME['.html'],
                                     headers={'content-security-policy': policy})
            if req.url == target['script']:
                require(req.resource_type == 'script' and 'referer' not in req.headers, 'loader-policy')
                counts['loader'] += 1
                return route.fulfill(body=OBSERVER, content_type=MIME['.js'])
            if req.url == WIDGET:
                return route.fulfill(body='/* inert */', content_type=MIME['.js'])
            _, file = approved_file(req.url, origin)
            require(file.suffix != '.html', 'unexpected-document')
            return route.fulfill(body=file.read_bytes(), content_type=MIME[file.suffix])
        except Exception:
            issues.append('unexpected-' + req.resource_type)
            return route.abort('blockedbyclient')

    try:
        ctx.route('**/*', intercept)
        if origin == ORIGIN and b'data-cpf-mode="production"' in data:
            production.install_policy(ctx)
        ctx.route_web_socket('**/*', lambda ws: (issues.append('socket'), ws.close()))
        ctx.add_init_script("document.addEventListener('securitypolicyviolation',()=>window.__policyViolation=true)")
        if preselected:
            ctx.add_init_script("localStorage.setItem('hfla_measurement_preference_v4',"
                                "JSON.stringify({at:Date.now(),consent:" + json.dumps(GRANTED) + "}))")
        if gpc:
            ctx.add_init_script("Object.defineProperty(navigator,'globalPrivacyControl',{value:true})")
        page = ctx.new_page()
        page.on('pageerror', lambda _: issues.append('script-error'))
        page.on('console', lambda event: issues.append('console-error') if event.type == 'error' else None)
        page.on('requestfailed', lambda _: issues.append('request-failed'))
        for i, query in enumerate(queries):
            counts.clear()
            response = page.goto(origin + PLANNER + '?' + query, wait_until='load')
            require(response.body() == data and response.header_values('content-security-policy') == [policy], 'response')
            if i == 0 and not preselected:
                require(not counts['loader'] and not page.evaluate(SNAPSHOT, target['queue'])['configs'], 'early')
                page.locator('[data-accept]').click()
            expected = i < len(queries) - 1 or safe
            if expected:
                wait_javascript(page, "q => window[q]?.some(c=>c[0]==='config')", target['queue'])
            page.wait_for_timeout(190)
            snap = page.evaluate(SNAPSHOT, target['queue'])
            require(not issues, issues[0] if issues else 'request')
            require(not snap['online'] and not snap.get('blocked') and snap['form'] and
                    snap['service'] == 'painting', 'page-health')
            require(not snap['private'] and snap.get('reads') is not False, 'identifier-visible')
            require(snap['configs'] == ([target['measurement'], production.ADS] if expected else []) and
                    counts['loader'] == int(expected) and
                    (snap.get('reads') is True) == expected, 'loader-count')
            require(snap['events'] == (['page_view'] if expected else []), 'passive-page')
    finally:
        ctx.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--preview', action='store_true')
    args = parser.parse_args()
    target = destination()
    mode = 'off' if args.preview else 'production'
    html = (ROOT / 'dist/plan-my-party/index.html').read_text('utf8')
    require(html.count('data-cpf-mode="' + mode + '"') == 1, 'build-mode')
    require((target['script'] in html) != args.preview, 'script-selection')
    require((target['collector'] in offline_policy(PLANNER)) != args.preview, 'collector-selection')
    failures = []
    suites = {'preview': [(str(i), host, [T], False, True, False) for i, host in enumerate(PREVIEWS)]}
    if args.preview:
        suites['copied-binding'] = [('canonical', ORIGIN, [T], False, True, False)]
    else:
        for name, cases in [('entry', ENTRY), ('saved', SAVED)]:
            suites[name] = [(key, ORIGIN, urls, safe, False, False) for key, urls, safe in cases]
        suites['gpc'] = [('stored-grant', ORIGIN, [T], False, True, True)]
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(('127.0.0.1', 0))
        flags = ['--disable-background-networking', '--disable-sync', '--disable-component-update',
                 '--disable-extensions', '--no-pings', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
                 '--proxy-server=http://127.0.0.1:' + str(sink.getsockname()[1]), '--proxy-bypass-list=<-loopback>']
        with pw.chromium.launch(channel='chrome', args=flags) as browser:
            print('Offline Chrome', browser.version, mode, flush=True)
            for name, cases in suites.items():
                passed = 0
                for view in SIZES:
                    for key, *args_for_case in cases:
                        try:
                            exercise(browser, target, view, *args_for_case)
                            passed += 1
                        except Exception as exc:
                            failure = str(exc) if type(exc) is AssertionError else type(exc).__name__
                            failures.append((name, view[0], key, failure))
                            print('FAIL', *failures[-1], flush=True)
                print(name, passed, '/', len(SIZES) * len(cases), flush=True)
    return int(bool(failures))


if __name__ == '__main__':
    raise SystemExit(main())
