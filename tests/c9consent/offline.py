"""Offline C9 production consent proof. Run with python -B tests/c9consent/offline.py [--out new.json].

Uses only local dist/, the pinned public destination in local Git, an empty loader
and synthetic APIs. Verifies the production queue boundary, never vendor delivery.
"""
import argparse
from datetime import date, timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
from time import monotonic
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cpf.hosted import (CAMPAIGN, FOUR, ID, MIME, PLANNER, PREFILL, RECEIPT,
                        ROOT, SERVICE, approved_file, offline_policy, require)

ORIGIN = 'https://happyfacesla.com'
SIZES = ((390, 844), (360, 800), (1300, 900))
MODES = ('grant', 'duplicate', 'deny', 'gpc')
EVENT = 'hfla_quote_submit'
FINISH = "r => hflaMeasure.finish('PLAN_MY_PARTY', r, 'hfla_quote_submit')"
DENIED = dict.fromkeys(FOUR, 'denied')
GRANTED = dict.fromkeys(FOUR, 'granted')


def collectors(target):
    return {target['collector'] + '/g/collect', 'https://analytics.google.com/g/collect',
            'https://stats.g.doubleclick.net/g/collect', 'https://www.google.com/g/collect',
            'https://www.google.com/measurement/conversion'}


def wait_javascript(page, fn, arg=None):
    # A Playwright string predicate invokes eval. Use a fixed function and poll from Python.
    deadline = monotonic() + 10
    while monotonic() < deadline:
        if page.evaluate(fn, arg):
            return
        page.wait_for_timeout(40)
    raise AssertionError('condition-timeout')


def destination():
    # No credential inheritance by Git, the Playwright driver or Chromium.
    keep = {'USERPROFILE', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'COMSPEC', 'APPDATA',
            'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMDATA', 'HOMEPATH', 'HOMEDRIVE', 'TEMP', 'TMP',
            'TMPDIR', 'HOME', 'LANG', 'SYSTEMDRIVE', 'PLAYWRIGHT_BROWSERS_PATH'}
    for name in list(os.environ):
        if name.upper() not in keep:
            del os.environ[name]
    command = ("import {approvedDestination} from './src/measurement/destination.mjs';"
               "console.log(JSON.stringify(approvedDestination()))")
    output = subprocess.check_output(['node', '--input-type=module', '-e', command], cwd=ROOT, timeout=20,
        env={**os.environ, 'GIT_ALLOW_PROTOCOL': 'file', 'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0'},
        stderr=subprocess.DEVNULL)
    target = json.loads(output)
    require(target['measurement'] == 'G-7NH6RY78TK', 'destination')
    return target


def documents(target):
    files = {}
    for path in (SERVICE, PLANNER):
        _, file = approved_file(ORIGIN + path, ORIGIN)
        data, csp = file.read_bytes(), offline_policy(path)
        require(data.count(b'data-cpf-mode="production"') == 1 and all(
            f'data-{key}="{target[key]}"'.encode() in data for key in ('queue', 'script', 'measurement')
        ), 'not-production')
        directives = {k: v for k, *v in (item.split() for item in csp.split(';') if item.strip())}
        scripts = directives['script-src']
        require("'self'" in scripts and 'https://' + urlsplit(target['script']).netloc in scripts
                and any(s.startswith("'sha256-") for s in scripts)
                and "'unsafe-inline'" not in scripts and "'unsafe-eval'" not in scripts
                and set(directives['connect-src']) == {"'self'", *collectors(target)}, 'production-csp')
        files[path] = (data, csp)
    return files


def complete_planner(page):
    require(page.locator('#step2-options [value="face-painting"]').is_checked(), 'prefill')
    for step, choice in enumerate(('birthday-party', None, '1-10', 'standard-party', '120'), 1):
        page.locator(f'#wizard-progress-bar[aria-valuenow="{step}"]').wait_for(state='attached')
        if choice:
            page.locator(f'#step{step}-options label[data-value="{choice}"]').click()
        if step == 3:
            page.locator('#field-kidsExact').fill('8')
        page.locator('#btn-next').click()
    page.locator('#field-eventDate').fill(str(date.today() + timedelta(days=45)))
    page.locator('#field-eventTimePreset').select_option('14:00')
    page.locator('#field-eventCity').fill('TestCity')
    page.locator('#field-travelBand').select_option('0')
    page.locator('#btn-next').click()
    page.locator('.wizard-step7-cta:visible').click()
    page.locator('#field-firstName').fill('Synthetic')
    page.locator('#field-lastName').fill('Fixture')
    page.locator('#field-email').fill('fixture@example.test')
    page.locator('#field-contact-method').select_option('email')
    page.locator('#field-consent5').check()


# Read the array that the real adapter installed. No transport shim, queue setter or preview capture.
STATE = """
({queue, measurement, script}) => ({
  commands: window[queue] ? Array.from(window[queue], command => Array.from(command)) : null,
  disabled: window['ga-disable-' + measurement] === true,
  loaders: Array.from(document.scripts).filter(s => s.src === script).length,
  clear: [localStorage, sessionStorage].every(s =>
    !s.getItem('hfla_evidence_v4') && !s.getItem('hfla_emitted_v4')),
  snapshot: hflaMeasure.snapshot()
})
"""


def verify_queue(commands, measurement, expected, path):
    require(commands[:4] == [['consent', 'default', DENIED], ['set', 'ads_data_redaction', True],
                             ['set', 'url_passthrough', False], ['consent', 'update', GRANTED]], 'grant-order')
    require(commands[4][0] == 'js' and commands[5] == ['config', measurement, dict(
        send_page_view=False, allow_google_signals=False, allow_ad_personalization_signals=False,
        allow_enhanced_conversions=False, page_location=ORIGIN + path, page_referrer='', page_title=''
    )], 'config')
    events = commands[6:]
    require(all(len(cmd) == 3 and cmd[0] == 'event' and cmd[2]['send_to'] == measurement for cmd in events),
            'unexpected-command')
    require(sum(cmd[1] == 'page_view' for cmd in events) == 1, 'page-view')
    require(not re.search(r'AW-|Fixture|Synthetic|TestCity|TEST-GCLID|example\.test|conversion_permit',
                          json.dumps(commands, default=str), re.I), 'queue-privacy')
    conversions = [cmd for cmd in events if cmd[1] in (EVENT, 'generate_lead', 'hire_face_painter_form_submit')
                   or {'lead_id', 'event_id', 'transaction_id'} & cmd[2].keys()]
    require(conversions == [['event', EVENT, dict(send_to=measurement, lead_id=ID, event_id=ID,
                                                  transaction_id=ID, click_evidence="google_marker")]] * expected, 'conversion')
    return events


def exercise(browser, target, files, size, mode, case):
    grant = mode in ('grant', 'duplicate')
    winner = int(mode == 'grant')
    receipt = {**RECEIPT, 'duplicate': mode == 'duplicate'}
    case.update(viewport=list(size), mode=mode, phase='initial', attempts=0, handoffs=0, conversions=0,
                interceptedLoaders=0, blockedRequests=0, cspViolations=0, pageErrors=0, assetReads=0)
    ctx = browser.new_context(offline=True, service_workers='block', accept_downloads=False,
                              viewport=dict(width=size[0], height=size[1]), is_mobile=size[0] < 768, has_touch=size[0] < 768)
    ctx.set_default_timeout(10000)
    failures, keys, calls = [], [], []
    allowed_loaders = 0

    def fail(label):
        failures.append(label)
        if label in case:
            case[label] += 1

    def intercept(route):
        req = route.request
        try:
            if req.url == target['script']:
                case['interceptedLoaders'] += 1
                require(req.method == 'GET' and req.resource_type == 'script' and 'referer' not in req.headers
                        and case['interceptedLoaders'] <= allowed_loaders, 'unapproved-loader')
                return route.fulfill(content_type='text/javascript', body='/* inert */')
            if req.method == 'GET':
                path, file = approved_file(req.url, ORIGIN)
                if path in files:
                    data, policy = files[path]
                    return route.fulfill(headers={'content-security-policy': policy, 'content-type': MIME['.html']},
                                         body=data)
                case['assetReads'] += 1
                return route.fulfill(content_type=MIME[file.suffix], body=file.read_bytes())
            require(req.method == 'POST' and req.headers.get('content-type') == 'application/json', 'unexpected-method')
            body = req.post_data_json
            if req.url == ORIGIN + '/api/booking-eligibility':
                calls.append('estimate')
                return route.fulfill(json=dict(ok=True, status='instant-book', availability={'canEstimate': True},
                                               pricing={'eventTotalCents': 27500}))
            if req.url == ORIGIN + '/api/quote-request':
                calls.append('quote')
                case['attempts'] += 1
                keys.append(body['quoteRequestIdempotencyKey'])
                snapshot = body['wave4']
                require(snapshot['consent'] == (GRANTED if grant else DENIED), 'quote-consent')
                if grant:
                    require(snapshot['latest']['params']['gclid'] == 'TEST-GCLID', 'quote-evidence')
                else:
                    require(not snapshot['latest'] and not snapshot['first'], 'denied-evidence')
                if len(keys) == 1:
                    return route.fulfill(status=503, json={'ok': False})
                require(len(keys) == 2 and keys[0] and keys[0] == keys[1], 'retry-key')
                return route.fulfill(json=receipt)
            if req.url == ORIGIN + '/api/conversion-handoff':
                calls.append('handoff')
                case['handoffs'] += 1
                require(winner and case['handoffs'] == 1 and body == dict(
                    lead_id=ID, conversion_permit=receipt['conversion_permit']), 'handoff')
                return route.fulfill(json=dict(ok=True, accepted=True, lead_id=ID, conversion_stage='web-lead-received'))
            raise AssertionError('unexpected-api')
        except Exception as exc:
            fail('blockedRequests')
            failures.append(str(exc) if type(exc) is AssertionError else 'route')
            return route.abort('blockedbyclient')

    def observe(active, expected=0, withdrawn=False):
        if active:
            wait_javascript(page, '() => window.__c9Ready === true')
        state = page.evaluate(STATE, target)
        require(not failures and case['interceptedLoaders'] == allowed_loaders, 'request-count')
        require(state['snapshot']['consent'] == (GRANTED if active else DENIED), 'consent')
        require(state['loaders'] == int(active) and state['disabled'] == withdrawn, 'loader-state')
        if active:
            return verify_queue(state['commands'], target['measurement'], expected, urlsplit(page.url).path)
        require(state['commands'] == ([['consent', 'update', DENIED]] if withdrawn else None), 'denied-queue')
        require(state['clear'] and not state['snapshot']['first'] and not state['snapshot']['latest'], 'storage')

    def visit(path, query=None, active=False):
        nonlocal allowed_loaders
        allowed_loaders += int(active)
        response = page.goto(ORIGIN + path + '?' + query) if query else page.reload()
        data, policy = files[path]
        require(response.status == 200 and response.body() == data and
                response.header_values('content-security-policy') == [policy], 'document')
        events = observe(active)
        require(not events or not any(cmd[1].endswith('_start') for cmd in events), 'passive-start')

    try:
        ctx.route('**/*', intercept)
        ctx.route_web_socket('**/*', lambda ws: (fail('blockedRequests'), ws.close()))
        ctx.on('weberror', lambda _: fail('pageErrors'))
        ctx.on('requestfailed', lambda _: fail('failed-request'))
        ctx.expose_binding('__c9Violation', lambda _: fail('cspViolations'))
        ctx.add_init_script("""
            document.addEventListener('securitypolicyviolation', () => __c9Violation());
            document.addEventListener('load', ({target}) => {
                const setup = document.querySelector('script[data-cpf-mode="production"]');
                if (target instanceof HTMLScriptElement && target.async && target.src === setup?.dataset.script)
                    window.__c9Ready = true;
            }, true);
        """)
        if mode == 'gpc':
            # Exercise GPC before consent code executes, including when this device previously opted in.
            ctx.add_init_script("""
                Object.defineProperty(navigator, 'globalPrivacyControl', {value:true});
                if (location.pathname === %s) {
                    const value = JSON.stringify({at: Date.now(), consent: %s});
                    localStorage.setItem('hfla_measurement_preference_v4', value);
                    window.__priorGrant = localStorage.getItem('hfla_measurement_preference_v4') === value;
                }
            """ % (json.dumps(SERVICE), json.dumps(GRANTED)))
        page = ctx.new_page()
        visit(SERVICE, CAMPAIGN)
        require('gclid' not in page.url and not page.evaluate("hflaMeasure.event('phone_click')"), 'default')
        if mode == 'gpc':
            require(page.evaluate('navigator.globalPrivacyControl && window.__priorGrant')
                    and page.locator('#hfla-gpc').is_visible() and page.locator('[data-accept]').is_disabled()
                    and page.locator('[data-save]').is_disabled(), 'gpc')
            case['gpcOverridesPriorGrant'] = True
        case['phase'] = 'choice'
        if grant:
            allowed_loaders += 1
            with page.expect_response(target['script']):
                page.locator('[data-accept]').click()
        else:
            page.locator('[data-reject]').click()
        observe(grant)
        case['phase'] = 'planner'
        visit(PLANNER, PREFILL, grant)
        complete_planner(page)
        case['phase'] = 'retry'
        page.locator('#btn-submit-quote').click()
        page.locator('#step8-fallback-cta').wait_for()
        observe(grant)
        require(calls == ['estimate', 'quote'], 'failed-quote')
        page.locator('#btn-submit-quote').click()
        page.locator('#wizard-confirm-reference').wait_for()
        if winner:
            wait_javascript(page, "q => window[q].some(c => c[1] === 'hfla_quote_submit')", target['queue'])
        events = observe(grant, winner)
        if grant:
            require([cmd[2]['planner_step'] for cmd in events if cmd[1] == 'hfla_planner_step'] == list(range(1, 9))
                    and sum(cmd[1] == 'hfla_planner_accepted' for cmd in events) == winner, 'planner-events')
        case['conversions'] = sum(cmd[1] == EVENT for cmd in events or [])
        case['phase'] = 'replay'
        require(not page.evaluate(FINISH, receipt), 'replayed-receipt')
        observe(grant, winner)
        visit(PLANNER, active=grant)
        require(not page.evaluate(FINISH, receipt), 'refresh-receipt')
        observe(grant)
        case['refreshDedup'] = True
        if grant:
            case['phase'] = 'withdraw'
            page.locator('#hfla-manage').click()
            # Probe in the very same click task, after the real rejection handler and before any timers.
            page.evaluate("""() => document.querySelector('[data-reject]').addEventListener('click', () => {
                window.__blocked = !hflaMeasure.event('phone_click');
            }, {once:true})""")
            page.locator('[data-reject]').click()
            observe(False, withdrawn=True)
            other = 'lead_' + 'b' * 28
            fresh = {**RECEIPT, 'lead_id': other, 'leadId': other, 'website_lead_id': other}
            require(page.evaluate('window.__blocked === true') and not page.evaluate(FINISH, fresh), 'withdrawal')
            observe(False, withdrawn=True)
            visit(PLANNER)
            case['withdrawalImmediate'] = True
        require(calls == ['estimate', 'quote', 'quote'] + ['handoff'] * winner, 'api-sequence')
        require(case['assetReads'] and len(keys) == 2 and keys[0] == keys[1], 'coverage')
        case['retrySameKey'] = True
        case['phase'] = 'passed'
    finally:
        ctx.close()
        if failures:
            raise AssertionError(failures[-1])


def run(report):
    target = destination()
    files = documents(target)
    report['documents'] = {path: dict(htmlSha256=sha256(html).hexdigest(), cspSha256=sha256(csp.encode()).hexdigest())
                           for path, (html, csp) in files.items()}
    from playwright.sync_api import sync_playwright
    # No proxy bypasses. A bound, non-listening loopback port also closes Chromium's
    # network path for background/redirect traffic outside the route handler.
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(('127.0.0.1', 0))
        flags = ['--disable-background-networking', '--disable-component-update', '--disable-sync',
                 '--disable-extensions', '--no-pings', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
                 '--proxy-server=http://127.0.0.1:' + str(sink.getsockname()[1]), '--proxy-bypass-list=<-loopback>']
        channel = None if Path(pw.chromium.executable_path).exists() else 'msedge'
        browser = pw.chromium.launch(channel=channel, args=flags)
        report['browser'] = browser.version
        try:
            for size in SIZES:
                for mode in MODES:
                    case = {}
                    report['cases'].append(case)
                    exercise(browser, target, files, size, mode, case)
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    if args.out and (args.out.suffix != '.json' or args.out.exists() or not args.out.parent.is_dir()):
        parser.error('expected new JSON path in existing directory')
    report = dict(ok=False, browserOffline=True, syntheticAPIs=True, loader='inert', boundary='production-queue',
                  cases=[])
    try:
        run(report)
        report['ok'] = True
    except Exception as exc:
        code = str(exc) if type(exc) is AssertionError else ''
        report['failure'] = code if re.fullmatch('[a-z-]{2,40}', code) else type(exc).__name__
    output = json.dumps(report, indent=2, allow_nan=False)
    if args.out:
        with args.out.open('x', encoding='utf8') as stream:
            stream.write(output + '\n')
    print(output)
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
