"""Qualify a pinned CPF preview. Only matched static GETs can leave the controller.

Build the matching preview dist/ first. Use --offline or --origin <verified
hash URL>, and --out <new.json>. No real API requests, artifacts or profiles.
"""
from datetime import date, timedelta
from hashlib import sha256
from http.client import HTTPSConnection
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
DIST = (ROOT / 'dist').resolve()
PIN = re.compile(r'https://[a-f0-9]{8}\.hfla-staging-preview\.pages\.dev')
SERVICE = '/face-painting-los-angeles/'
PLANNER = '/plan-my-party/'
CAMPAIGN = 'gclid=TEST-GCLID&utm_source=google'
PREFILL = 'service=face-painting'
ID = 'lead_' + 'a' * 28
RECEIPT = dict(ok=True, received=True, persisted=True, duplicate=False, leadId=ID, website_lead_id=ID,
               lead_id=ID, conversion_eligible=True, conversion_permit='fadaface-cafe-4ddd-8eee-eeeeeeeeeeee')
MIME = {'.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png',
        '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
        '.woff2': 'font/woff2', '.avif': 'image/avif'}
FOUR = {'analytics_storage', 'ad_storage', 'ad_user_data', 'ad_personalization'}


def require(ok, code):
    if not ok:
        raise AssertionError(code)


def access(offline, origin):
    require(PIN.fullmatch(origin), 'origin-shape')
    auth = {}
    if not offline:
        require(origin == os.environ.pop('STAGING_PREVIEW_ORIGIN', ''), 'origin-mismatch')
        for name in ('CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET'):
            value = os.environ.pop(name, '')
            require(re.fullmatch(r'[!-~]{1,512}', value), 'missing-access')
            auth[name.replace('_', '-')] = value
    # Neither Playwright's driver nor any process it launches inherits tokens.
    safe = {'USERPROFILE', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC',
            'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'APPDATA', 'HOMEPATH', 'HOMEDRIVE',
            'TEMP', 'TMP', 'TMPDIR', 'HOME', 'LANG', 'SYSTEMDRIVE'}
    for name in list(os.environ):
        if name.upper() not in safe:
            del os.environ[name]
    return auth


def approved_file(url, origin):
    u = urlsplit(url)
    require(u.scheme + '://' + u.netloc == origin and not u.fragment, 'origin')
    if u.path in (SERVICE, PLANNER):
        require(u.query in ('', CAMPAIGN if u.path == SERVICE else PREFILL), 'query')
        asset = u.path + 'index.html'
    else:
        require(not u.query and re.fullmatch(r'/(?:_astro/|images/|favicon)[A-Za-z0-9._/-]+', u.path), 'asset')
        require('..' not in u.path and '//' not in u.path, 'asset')
        asset = u.path
    file = (DIST / asset[1:]).resolve()
    require(file.is_relative_to(DIST) and file.is_file() and file.suffix in MIME, 'missing-asset')
    require(file.suffix != '.html' or u.path in (SERVICE, PLANNER), 'unexpected-html')
    return u.path, file


def get_static(origin, path, auth, expected, html):
    # Do not pass browser-supplied headers, parameters, body or cookies.
    require(PIN.fullmatch(origin) and (path in (SERVICE, PLANNER) or
            re.fullmatch(r'/_astro/[a-zA-Z0-9_.-]+\.(?:js|css)', path)), 'fetch-scope')
    conn = HTTPSConnection(urlsplit(origin).hostname, timeout=15)
    conn.set_debuglevel(0)
    try:
        conn.request('GET', path, headers={**auth, 'Accept-Encoding': 'identity'})
        res = conn.getresponse()  # http.client never follows a redirect or uses a proxy.
        require(res.status == 200 and res.getheader('Location') is None, 'http-or-redirect')
        require('noindex' in res.getheader('X-Robots-Tag', '').lower(), 'missing-noindex')
        require(res.getheader('Content-Encoding', 'identity').lower() == 'identity', 'encoding')
        headers = {key: res.getheader(key) for key in ('content-type', 'content-security-policy',
                   'referrer-policy', 'x-content-type-options', 'x-robots-tag') if res.getheader(key)}
        require(not html or 'content-security-policy' in headers, 'missing-csp')
        data = res.read(len(expected) + 1)
        require(sha256(data).digest() == sha256(expected).digest(), 'static-mismatch')
        return data, headers
    finally:
        conn.close()


def offline_policy(path):
    current = ''
    matches = {}
    for line in (DIST / '_headers').read_text(encoding='utf8').splitlines():
        if line.startswith('/'):
            current = line.strip()
        elif line.strip().lower().startswith('content-security-policy:'):
            matches[current] = line.split(':', 1)[1].strip()
    csp = matches.get(path) or matches.get(path + 'index.html') or matches.get('/*')
    require(csp, 'offline-policy')
    return csp


class Assets:
    def __init__(self, origin, offline, auth, stats):
        self.origin, self.offline, self.auth, self.stats = origin, offline, auth, stats
        self.cache = {}
        self.failed = False

    def read(self, url):
        require(not self.failed, 'transport-closed')
        path, file = approved_file(url, self.origin)
        if path in self.cache:
            return self.cache[path]
        data = file.read_bytes()
        headers = {'content-type': MIME[file.suffix]}
        html = file.suffix == '.html'
        if file.suffix in ('.html', '.css', '.js'):
            if self.offline:
                if html:
                    headers['content-security-policy'] = offline_policy(path)
            else:
                data, headers = get_static(self.origin, path, self.auth, data, html)
                self.stats['verifiedStaticGets'] += 1
            if html:
                policy = headers['content-security-policy']
                require('script-src' in policy and "'unsafe-eval'" not in policy, 'csp-policy')
            self.stats['assets'][file.suffix[1:]] += 1
        else:
            self.stats['localMedia'] += 1
        self.cache[path] = (data, headers)
        return data, headers


INIT = """
(() => {
  const commands = [];
  let violations = 0, shift = 0;
  document.addEventListener('securitypolicyviolation', () => violations++);
  new PerformanceObserver(list => {
    for (const entry of list.getEntries()) if (!entry.hadRecentInput) shift += entry.value;
  }).observe({type:'layout-shift', buffered:true});
  Object.defineProperty(window, 'hflaGoogleCapture', {value:Object.freeze((...args)=>{
    commands.push(structuredClone(args));
    return true;
  })});
  Object.defineProperty(window, '__cpf', {value:()=>{
    const events = commands.filter(a=>a[0]==='event');
    const count = n=>events.filter(a=>a[1]===n).length;
    const denied = a=>a?.[0]==='consent' && ['analytics_storage','ad_storage','ad_user_data','ad_personalization']
        .every(k=>a[2]?.[k]==='denied');
    const conversions = events.filter(a=>a[1]==='hfla_quote_submit');
    const defaults = commands.findIndex(a=>a[0]==='consent' && a[1]==='default');
    const updated = commands.findIndex(a=>a[0]==='consent' && a[1]==='update' && a[2]?.analytics_storage==='granted');
    const config = commands.findIndex(a=>a[0]==='config');
    return {
      violations, shift, total:commands.length, events:events.length, starts:count('hfla_quote_start'),
      steps:events.filter(a=>a[1]==='hfla_planner_step').map(a=>a[2]?.planner_step),
      accepted:count('hfla_planner_accepted'), conversions:conversions.length,
      valid:defaults===0 && denied(commands[0]) && updated>0 && config>updated &&
        commands[config][1]==='G-7NH6RY78TK' && commands[config][2]?.send_page_view===false &&
        count('page_view')===1,
      safe:!/(?:AW-|Fixture|Synthetic|TestCity|TEST-GCLID|example.test|conversion_permit)/i.test(JSON.stringify(commands)) &&
        conversions.every(a=>a[2]?.send_to==='G-7NH6RY78TK' && a[2]?.lead_id==='lead_'+'a'.repeat(28) &&
          a[2].event_id===a[2].lead_id && a[2].transaction_id===a[2].lead_id),
      stopped:commands.at(-1)?.[1]==='update' && denied(commands.at(-1)),
      empty:!window.hflaMeasure.snapshot().latest && !localStorage.getItem('hfla_evidence_v4') &&
        !localStorage.getItem('hfla_emitted_v4'),
      noVendor:!window['g'+'tag'] && !window['data'+'Layer'] && !window['clar'+'ity'],
    };
  }});
})();
"""


def exercise(browser, assets, width, height, mode):
    allow = mode in ('allow', 'duplicate')
    winner = mode == 'allow'
    case = dict(viewport=[width, height], mode=mode, phase='initial', cls=0.0, csp=0,
                passiveStarts=0, steps=0, attempts=0, handoffs=0, conversions=0, reloadBack=False)
    assets.stats['cases'].append(case)
    context = browser.new_context(offline=True, service_workers='block', accept_downloads=False,
                                  viewport=dict(width=width, height=height), has_touch=width < 768, is_mobile=width < 768)
    context.set_default_timeout(12000)
    keys, errors, calls = [], [], []

    def intercept(route):
        req = route.request
        try:
            if req.method == 'GET':
                data, headers = assets.read(req.url)
                return route.fulfill(status=200, headers=headers, body=data)
            require(req.method == 'POST' and req.headers.get('content-type') == 'application/json', 'method')
            body = req.post_data_json
            if req.url == assets.origin + '/api/booking-eligibility':
                calls.append('estimate')
                return route.fulfill(json=dict(ok=True, status='instant-book', availability={'canEstimate': True},
                                               pricing={'eventTotalCents': 27500}))
            if req.url == assets.origin + '/api/quote-request':
                calls.append('quote')
                case['attempts'] += 1
                keys.append(body['quoteRequestIdempotencyKey'])
                snapshot = body['wave4']
                require(set(snapshot['consent']) == FOUR, 'purposes')
                if allow:
                    require(snapshot['latest']['params']['gclid'] == 'TEST-GCLID', 'attribution')
                else:
                    require(not snapshot['first'] and not snapshot['latest'] and
                            set(snapshot['consent'].values()) == {'denied'}, 'denial')
                if len(keys) == 1:
                    return route.fulfill(status=503, json={'ok': False})
                require(len(keys) == 2 and keys[0] and keys[0] == keys[1], 'retry-key')
                # The duplicate intentionally retains a positive permit to prove the client rejects it.
                return route.fulfill(json={**RECEIPT, 'duplicate': mode == 'duplicate'})
            if req.url == assets.origin + '/api/conversion-handoff':
                calls.append('handoff')
                case['handoffs'] += 1
                require(winner and case['handoffs'] == 1 and body == dict(
                    lead_id=ID, conversion_permit=RECEIPT['conversion_permit']), 'unexpected-handoff')
                return route.fulfill(json=dict(ok=True, accepted=True, lead_id=ID, conversion_stage='web-lead-received'))
            raise AssertionError('unexpected-api')
        except Exception as exc:
            assets.failed = True
            errors.append(str(exc) if type(exc) is AssertionError else 'transport')
            return route.abort()

    context.route('**/*', intercept)
    context.route_web_socket('**/*', lambda ws: (errors.append('socket'), ws.close()))
    page = context.new_page()
    page.on('pageerror', lambda _: errors.append('page-error'))
    page.add_init_script(("Object.defineProperty(navigator,'globalPrivacyControl',{value:true});"
                          if mode == 'gpc' else '') + INIT)

    def observe(passive=False):
        if passive:
            page.evaluate('async()=>{await document.fonts.ready}')
            page.wait_for_timeout(600)
        s = page.evaluate('__cpf()')
        case['cls'] = max(case['cls'], s['shift'])
        case['csp'] += s['violations']
        require(case['cls'] <= .10 and not case['csp'], 'layout-or-csp')
        require(s['safe'] and s['noVendor'] and not errors, 'privacy-or-page')
        if passive:
            case['passiveStarts'] += s['starts']
            require(not s['starts'] and not s['conversions'], 'passive')
        return s

    try:
        case['phase'] = 'landing'
        page.goto(assets.origin + SERVICE + '?' + CAMPAIGN, timeout=60000)
        initial = observe(True)
        require(not initial['events'] and initial['empty'] and 'gclid' not in page.url, 'default')
        require(page.evaluate("Object.values(hflaMeasure.snapshot().consent).every(v=>v==='denied')"), 'default-grants')
        if mode == 'gpc':
            require(page.evaluate('navigator.globalPrivacyControl') and
                    page.locator('[data-accept]').is_disabled() and page.locator('[data-save]').is_disabled(), 'gpc')
        case['phase'] = 'choice'
        page.locator('[data-accept]' if allow else '[data-reject]').click()
        chosen = observe()
        require(chosen['valid'] if allow else not chosen['events'] and chosen['empty'], 'policy')
        case['phase'] = 'planner'
        page.goto(assets.origin + PLANNER + '?' + PREFILL, timeout=60000)
        passive = observe(True)
        require(passive['valid'] if allow else not passive['events'] and passive['empty'], 'choice-persistence')
        require(page.locator('#step2-options [value="face-painting"]').is_checked(), 'prefill')
        if page.locator('#hfla-choice').is_visible():
            require(mode == 'gpc', 'unexpected-dialog')
            page.locator('[data-reject]').click()
        for number in range(1, 9):
            case['phase'] = 'step-' + str(number)
            page.locator(f'#wizard-progress-bar[aria-valuenow="{number}"]').wait_for(state='attached')
            require(page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'overflow')
            case['steps'] = number
            if number < 6:
                if number != 2:
                    choice = ('birthday-party', 'face-painting', '1-10', 'standard-party', '120')[number - 1]
                    page.locator(f'#step{number}-options label[data-value="{choice}"]').click()
                if number == 3:
                    page.locator('#field-kidsExact').fill('8')
            elif number == 6:
                page.locator('#field-eventDate').fill(str(date.today() + timedelta(days=45)))
                page.locator('#field-eventTimePreset').select_option('14:00')
                page.locator('#field-eventCity').fill('TestCity')
                page.locator('#field-travelBand').select_option('0')
            elif number == 7:
                page.locator('.wizard-step7-cta:visible').click()
                continue
            else:
                break
            page.locator('#btn-next').click()
        page.locator('#field-firstName').fill('Synthetic')
        page.locator('#field-lastName').fill('Fixture')
        page.locator('#field-email').fill('fixture@example.test')
        page.locator('#field-contact-method').select_option('email')
        page.locator('#btn-submit-quote').click()
        require(not keys and page.locator('#step8-error').is_visible(), 'contact-choice')
        page.locator('#field-consent5').check()
        case['phase'] = 'failed-attempt'
        page.locator('#btn-submit-quote').click()
        page.locator('#step8-fallback-cta').wait_for()
        require(not observe()['conversions'] and not case['handoffs'], 'failed-conversion')
        case['phase'] = 'retry'
        page.locator('#btn-submit-quote').click()
        page.locator('#wizard-confirm-reference').wait_for()
        page.wait_for_timeout(250)
        end = observe()
        case['conversions'] = end['conversions']
        require(calls == ['estimate', 'quote', 'quote'] + (['handoff'] if winner else []), 'api-sequence')
        require(end['conversions'] == int(winner) and end['accepted'] == int(winner), 'conversion')
        if allow:
            require(end['steps'] == list(range(1, 9)) and end['starts'] == 1, 'diagnostics')
        else:
            require(not end['events'] and end['empty'], 'denied-events')
        case['phase'] = 'replay'
        page.reload()
        observe(True)
        if allow:
            replay = {**RECEIPT, 'duplicate': not winner}
            require(not page.evaluate("r=>hflaMeasure.finish('PLAN_MY_PARTY',r,'hfla_quote_submit')", replay), 'replay')
        page.go_back()
        observe(True)
        page.go_forward()
        observe(True)
        require(len(keys) == 2 and case['handoffs'] == int(winner), 'history')
        case['reloadBack'] = True
        if allow:
            case['phase'] = 'withdraw'
            page.locator('#hfla-manage').click()
            page.locator('[data-reject]').click()
            final = observe()
            require(final['stopped'] and final['empty'] and not page.evaluate(
                "hflaMeasure.event('phone_click')"), 'withdrawal')
        case['phase'] = 'passed'
    finally:
        context.close()
        if errors:
            raise AssertionError(errors[0])


def main():
    if len(sys.argv) == 4 and sys.argv[1:3] == ['--offline', '--out']:
        offline, origin = True, 'https://c0ffee00.hfla-staging-preview.pages.dev'
    elif len(sys.argv) == 5 and sys.argv[1] == '--origin' and sys.argv[3] == '--out':
        offline, origin = False, sys.argv[2]
    else:
        return 2
    target = Path(sys.argv[-1])
    if target.suffix != '.json' or target.exists() or not target.parent.is_dir():
        return 2
    stats = dict(ok=False, offline=offline, verifiedStaticGets=0, localMedia=0, assets=dict(html=0, css=0, js=0),
                 cases=[], syntheticAPI=True, browserOffline=True)
    try:
        auth = access(offline, origin)
        assets = Assets(origin, offline, auth, stats)
        # Pin both documents before opening any browser session.
        for path in (PLANNER, SERVICE):
            html, _ = assets.read(origin + path)
            require(b'data-cpf-mode="capture"' in html, 'not-capture')
        from playwright.sync_api import sync_playwright
        with sync_playwright() as pw:
            browser = pw.chromium.launch(channel='msedge' if sys.platform == 'win32' else None,
                args=['--disable-background-networking', '--disable-component-update', '--no-pings',
                      '--disable-sync', '--disable-extensions', '--no-proxy-server',
                      '--host-resolver-rules=MAP * ~NOTFOUND'])
            try:
                for size in ((390, 844), (360, 800), (1300, 900)):
                    for mode in ('allow', 'duplicate', 'deny', 'gpc'):
                        exercise(browser, assets, *size, mode)
            finally:
                browser.close()
        require(all(stats['assets'].values()), 'asset-coverage')
        stats['ok'] = True
    except Exception as exc:
        code = str(exc) if type(exc) is AssertionError else ''
        stats['failure'] = code if re.fullmatch('[a-z-]{2,40}', code) else 'runner'
    with target.open('x', encoding='utf8') as output:
        json.dump(stats, output, indent=2, allow_nan=False)
        output.write('\n')
    return 0 if stats['ok'] else 1


if __name__ == '__main__':
    try:
        status = main()
    except Exception:
        status = 2
    sys.exit(status)
