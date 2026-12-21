"""Opt-in C9 diagnostic. One credential-free public script GET, then offline Chromium.

python -B tests/c9consent/loader.py --public-bootstrap [--out new.json]

No browser request can be forwarded. Only aggregate counts leave the test.
"""
import argparse
from collections import Counter
from http.client import HTTPSConnection
import json
from hashlib import sha256
from pathlib import Path
import re
import socket
from urllib.parse import parse_qs, urlsplit

from offline import (EVENT, FINISH, ID, MIME, ORIGIN, PLANNER, PREFILL, RECEIPT, approved_file,
                     collectors, complete_planner, destination, documents, require, wait_javascript)

KNOWN_EVENTS = {EVENT, 'page_view', 'hfla_quote_start', 'hfla_planner_step', 'hfla_planner_accepted',
                'hfla_planner_exit', 'hfla_planner_error', 'scroll', 'form_start', 'form_submit',
                'user_engagement', 'generate_lead', 'hire_face_painter_form_submit', 'phone_click'}
MAX_BYTES = 4 * 1024 * 1024


def public_bootstrap(target, report):
    # Input is exclusively approvedDestination(), pinned by the reviewed destination digest.
    url = urlsplit(target['script'])
    require(url.scheme == 'https' and url.netloc == url.hostname and not url.fragment
            and url.query == 'id=' + target['measurement'], 'bootstrap-url')
    conn = HTTPSConnection(url.hostname, timeout=15)
    try:
        conn.request('GET', url.path + '?' + url.query, headers={'Accept-Encoding': 'identity'})
        response = conn.getresponse()
        report['bootstrapHttp'] = response.status
        require(response.status == 200 and response.getheader('Location') is None, 'bootstrap-http')
        require(response.headers.get_content_type() in ('text/javascript', 'application/javascript')
                and response.getheader('Content-Encoding', 'identity') == 'identity', 'bootstrap-mime')
        script = response.read(MAX_BYTES + 1)
        require(0 < len(script) <= MAX_BYTES, 'bootstrap-size')
        return script
    finally:
        conn.close()


def record_events(req, target, report):
    # Batched hits share URL parameters and put event-specific parameters on separate body lines.
    query = parse_qs(urlsplit(req.url).query, max_num_fields=512)
    conversion = urlsplit(req.url).path == '/measurement/conversion'
    if query.get('tid') != [target['measurement']]:
        report['issues']['destination'] += 1
    body = (req.post_data_buffer or b'').decode('utf8')
    for fields in [query] + [parse_qs(row, max_num_fields=512) for row in body.splitlines()]:
        if any(re.search(r'fixture|testcity|synthetic|example\.test|conversion_permit', value, re.I)
               for values in fields.values() for value in values):
            report['issues']['fixture-data'] += 1
        for name in fields.get('en', []):
            channel = 'googleConversion' if conversion else 'events'
            report[channel][name if name in KNOWN_EVENTS else 'other'] += 1
            if fields.get('tid', query.get('tid')) != [target['measurement']]:
                report['issues']['destination'] += 1


def exercise(browser, target, files, script, report, mode):
    # Keep the browser behind a dead, no-bypass proxy, DNS disabled and all routes
    # fulfilled locally. Chromium offline emulation aborts intercepted keepalive fetches.
    ctx = browser.new_context(service_workers='block', accept_downloads=False,
                              viewport=dict(width=1300, height=900))
    ctx.set_default_timeout(12000)
    hosts, paths, events, issues = (report[key] for key in ('hosts', 'paths', 'events', 'issues'))
    approved = {urlsplit(u).hostname for u in (ORIGIN, target['script'], *collectors(target))}
    accepts = mode in ('grant', 'duplicate')
    winner = int(mode == 'grant')
    receipt = {**RECEIPT, 'duplicate': mode == 'duplicate'}
    keys = []
    granted = False

    def issue(name):
        issues[name] += 1

    def violation(_, details):
        report['violations'].append(details)
        directive = details['effectiveDirective']
        issue('csp')
        report['directives'][directive if directive in (
            'connect-src', 'img-src', 'script-src', 'script-src-elem', 'frame-src', 'style-src',
            'font-src', 'worker-src', 'default-src') else 'other'] += 1

    def intercept(route):
        req = route.request
        try:
            host = urlsplit(req.url).hostname
            hosts[host if host in approved else 'other'] += 1
            if req.url == target['script']:
                paths['bootstrap'] += 1
                require(granted and paths['bootstrap'] <= paths['planner'] and req.method == 'GET'
                        and req.resource_type == 'script' and 'referer' not in req.headers, 'loader')
                return route.fulfill(content_type='text/javascript', body=script)
            if req.url.partition('?')[0] in collectors(target):
                paths['collector'] += 1
                if not granted:
                    issue('collector-outside-grant')
                if req.method not in ('GET', 'POST'):
                    issue('collector-method')
                else:
                    record_events(req, target, report)
                return route.fulfill(status=200, content_type='text/plain', body='OK', headers={
                    'access-control-allow-origin': ORIGIN,'access-control-allow-credentials':'true',
                    'cache-control':'no-store','cross-origin-resource-policy':'cross-origin'})
            if req.method == 'GET' and req.url.startswith(ORIGIN + '/'):
                path, file = approved_file(req.url, ORIGIN)
                if path == PLANNER:
                    paths['planner'] += 1
                    data, policy = files[path]
                    return route.fulfill(headers={'content-security-policy': policy, 'content-type': MIME['.html']},
                                         body=data)
                paths['asset'] += 1
                return route.fulfill(content_type=MIME[file.suffix], body=file.read_bytes())
            if req.method == 'POST' and req.url == ORIGIN + '/api/booking-eligibility':
                paths['estimate'] += 1
                return route.fulfill(json=dict(ok=True, status='instant-book', availability={'canEstimate': True},
                                               pricing={'eventTotalCents': 27500}))
            if req.method == 'POST' and req.url == ORIGIN + '/api/quote-request':
                paths['quote'] += 1
                keys.append(req.post_data_json['quoteRequestIdempotencyKey'])
                if len(keys) == 1:
                    return route.fulfill(json={'ok':False})
                require(len(keys)==2 and keys[0] and keys[0]==keys[1], 'retry')
                return route.fulfill(json=receipt)
            if req.method == 'POST' and req.url == ORIGIN + '/api/conversion-handoff':
                paths['handoff'] += 1
                require(granted and winner and paths['handoff']==1 and req.post_data_json == dict(
                    lead_id=ID, conversion_permit=RECEIPT['conversion_permit']), 'handoff')
                return route.fulfill(json=dict(ok=True, accepted=True, lead_id=ID, conversion_stage='web-lead-received'))
            paths['other'] += 1
            issue('unapproved-request')
            return route.fulfill(status=204, body='')
        except Exception:
            issue('route')
            return route.abort('blockedbyclient')

    try:
        ctx.route('**/*', intercept)
        ctx.route_web_socket('**/*', lambda ws: (issue('socket'), ws.close()))
        def failure(kind, detail):
            issue(kind)
            report['errors'].append({'type': kind, 'detail': str(detail)[:3000]})
        ctx.on('weberror', lambda e: failure('page', e.error.stack or e.error))
        ctx.on('requestfailed', lambda req: failure('network', (req.resource_type,urlsplit(req.url).path,req.failure)))
        ctx.on('console', lambda msg: failure('console', msg.text) if msg.type == 'error' else None)
        ctx.expose_binding('__c9Violation', violation)
        ctx.add_init_script("""
            document.addEventListener('securitypolicyviolation', e => __c9Violation({
                blockedURI:e.blockedURI, violatedDirective:e.violatedDirective,
                effectiveDirective:e.effectiveDirective, sourceFile:e.sourceFile,
                lineNumber:e.lineNumber, columnNumber:e.columnNumber, sample:e.sample,
                disposition:e.disposition, documentURI:e.documentURI, statusCode:e.statusCode
            }));
            document.addEventListener('load', ({target}) => {
                const setup = document.querySelector('script[data-cpf-mode="production"]');
                if (target instanceof HTMLScriptElement && target.async && target.src === setup?.dataset.script)
                    window.__c9Ready = true;
            }, true);
        """)
        if mode == 'gpc':
            ctx.add_init_script("""Object.defineProperty(navigator,'globalPrivacyControl',{value:true});""")
        page = ctx.new_page()
        response = page.goto(ORIGIN + PLANNER + '?' + PREFILL)
        data, policy = files[PLANNER]
        require(response.body() == data and response.header_values('content-security-policy') == [policy], 'document')
        require(not paths['bootstrap'] and not paths['collector'], 'pre-grant')
        granted = accepts
        page.locator('[data-accept]' if accepts else '[data-reject]').click()
        if accepts:
            report['phase']='wait-for-loader'
            wait_javascript(page, '() => window.__c9Ready === true')
            require(page.evaluate("q => window[q].filter(c => c[1] === 'page_view').length === 1", target['queue']),
                    'buffered-page')
        else:
            require(not page.evaluate("() => hflaMeasure.event('phone_click')"), 'denial')
        require(not events['hfla_quote_start'], 'passive')
        report['phase']='complete-planner'
        complete_planner(page)
        page.locator('#btn-submit-quote').click()
        page.locator('#step8-fallback-cta').wait_for()
        require(not paths['handoff'], 'failed-receipt')
        page.locator('#btn-submit-quote').click()
        page.locator('#wizard-confirm-reference').wait_for()
        if winner:
            wait_javascript(page, "q => window[q].some(c => c[1] === 'hfla_quote_submit')", target['queue'])
        require(not page.evaluate(FINISH, receipt), 'replay')
        report['phase']='batch'
        # Allow batching and delayed hit dispatch, including any unexpected repeat.
        page.wait_for_timeout(4500)
        report['phase']='refresh'
        page.reload()
        if accepts:
            wait_javascript(page, '() => window.__c9Ready === true')
        require(not page.evaluate(FINISH, receipt), 'refresh')
        page.wait_for_timeout(1500)
        if accepts:
            report['phase']='withdraw'
            page.locator('#hfla-manage').click()
            page.locator('[data-reject]').click()
        granted = False
        require(not page.evaluate("() => hflaMeasure.event('phone_click')"), 'withdrawal')
        page.wait_for_timeout(1300)
        page.goto('about:blank')
        page.wait_for_timeout(250)
    except Exception as exc:
        report['errors'].append({'type':'driver','detail':str(exc)[:3000]})
        page.wait_for_timeout(1000)
        raise
    finally:
        ctx.close()
    require(paths['planner']==2 and paths['estimate']==1 and paths['quote']==2 and
            paths['bootstrap']==2*int(accepts) and paths['handoff']==winner, 'sequence')
    require(accepts or not paths['collector'], 'denied-collector')
    require(report['googleConversion'][EVENT] <= winner, 'secondary-duplication')
    require(events[EVENT] == winner and not any(events[n] for n in (
        'generate_lead', 'hire_face_painter_form_submit', 'phone_click')), 'collector-event')
    require(not issues, 'browser-issues')
    report['phase']='passed'


def run(report):
    target = destination()
    files = documents(target)
    script = public_bootstrap(target, report)
    report['scriptSha256'] = sha256(script).hexdigest()
    report['documentSha256'] = sha256(files[PLANNER][0]).hexdigest()
    from playwright.sync_api import sync_playwright
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(('127.0.0.1', 0))
        flags = ['--disable-background-networking', '--disable-component-update', '--disable-sync',
                 '--disable-extensions', '--no-pings', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
                 '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
                 '--proxy-server=http://127.0.0.1:' + str(sink.getsockname()[1]), '--proxy-bypass-list=<-loopback>']
        channel = None if Path(pw.chromium.executable_path).exists() else 'msedge'
        browser = pw.chromium.launch(channel=channel, args=flags)
        try:
            report['cases']=[]
            for mode in ('grant','duplicate','deny','gpc'):
                case = dict(mode=mode, hosts=Counter(), paths=Counter(), events=Counter(), googleConversion=Counter(), directives=Counter(),
                            issues=Counter(), violations=report['violations'], errors=report['errors'])
                try:
                    exercise(browser, target, files, script, case, mode)
                except Exception as exc:
                    code = str(exc) if type(exc) is AssertionError else ''
                    case['failure'] = code if re.fullmatch('[a-z-]{2,40}',code) else type(exc).__name__
                finally:
                    report['cases'].append({k:v for k,v in case.items() if k not in ('errors','violations')})
                    for k in ('hosts','paths','events','directives','issues'):
                        report[k].update(case[k])
            require(all(row.get('phase')=='passed' and not row.get('failure')
                        for row in report['cases']), 'real-loader-matrix')
        finally:
            browser.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--public-bootstrap', action='store_true', required=True)
    parser.add_argument('--out', type=Path)
    args = parser.parse_args()
    if args.out and (args.out.suffix != '.json' or args.out.exists() or not args.out.parent.is_dir()):
        parser.error('expected new JSON path in existing directory')
    report = dict(ok=False, browserEgress='denied by proxy and route interception', collector='intercepted', hosts=Counter(), paths=Counter(),
                  events=Counter(), directives=Counter(), issues=Counter(), violations=[], errors=[])
    try:
        run(report)
        report['ok'] = True
    except Exception as exc:
        code = str(exc) if type(exc) is AssertionError else ''
        report['failure'] = code if re.fullmatch('[a-z-]{2,40}', code) else type(exc).__name__
        if isinstance(exc, OSError) and exc.errno is not None:
            report['errno'] = exc.errno
    output = json.dumps(report, indent=2)
    if args.out:
        with args.out.open('x', encoding='utf8') as stream:
            stream.write(output + '\n')
    print(json.dumps({k:v for k,v in report.items() if k not in ('errors','violations')}))
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
