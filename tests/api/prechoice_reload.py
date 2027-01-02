"""Exercise pre-choice reloads and legacy storage in offline, production-mode Chrome."""
from urllib.parse import urlsplit
from address_isolation import (GRANTED, MIME, OBSERVER, ORIGIN, PLANNER, ROOT, SIZES,
                               SNAPSHOT, T, WIDGET, approved_file, destination, json,
                               offline_policy, require, socket, sync_playwright, wait_javascript)
from c9consent import production

CASES = ('unrelated', 'unchosen', 'refused', 'gpc', 'abandoned', 'mixed', 'space')
SEED = """({mode,grant}) => {
  if(performance.getEntriesByType('navigation')[0]?.type==='reload')return;
  if(mode==='gpc')Object.defineProperty(navigator,'globalPrivacyControl',{value:true});
  if(['mixed','space','abandoned'].includes(mode)){
    const params=mode==='mixed'?{'utm[source][gclid]':'TEST-Current'}:
        {gclid:mode==='space'?'TEST Current':'TEST-Current'};
    localStorage.setItem('hfla_evidence_v4',JSON.stringify({latest:{at:Date.now(),params}}));
    if(mode!=='abandoned')localStorage.setItem('hfla_measurement_preference_v4',
        JSON.stringify({at:Date.now(),consent:grant}));
  }
}"""


def run(browser, target, view, mode):
    width, height = view
    ctx = browser.new_context(offline=True, service_workers='block', accept_downloads=False,
                              viewport=dict(width=width, height=height), is_mobile=width < 768, has_touch=width < 768)
    ctx.set_default_timeout(5000)
    issues, reads = [], []

    def intercept(route):
        req = route.request
        try:
            require(req.method == 'GET', 'unexpected-method')
            if req.is_navigation_request():
                require(req.url.startswith(ORIGIN + '/') and urlsplit(req.url).path == PLANNER, 'navigation')
                return route.fulfill(body=(ROOT / 'dist/plan-my-party/index.html').read_bytes(),
                                     content_type=MIME['.html'], headers={'content-security-policy': offline_policy(PLANNER)})
            if req.url == target['script']:
                reads.append(True)
                return route.fulfill(body=OBSERVER, content_type=MIME['.js'])
            if req.url == WIDGET:
                return route.fulfill(body='/* inert */', content_type=MIME['.js'])
            _, file = approved_file(req.url, ORIGIN)
            require(file.suffix != '.html', 'unexpected-document')
            return route.fulfill(body=file.read_bytes(), content_type=MIME[file.suffix])
        except Exception:
            issues.append('unexpected-' + req.resource_type)
            return route.abort('blockedbyclient')

    try:
        ctx.route('**/*', intercept)
        production.install_policy(ctx)
        ctx.route_web_socket('**/*', lambda ws: (issues.append('socket'), ws.close()))
        ctx.add_init_script('(' + SEED + ')(' + json.dumps(dict(mode=mode, grant=GRANTED)) + ')')
        page = ctx.new_page()
        page.on('pageerror', lambda _: issues.append('script-error'))
        page.on('console', lambda event: issues.append('console-error') if event.type == 'error' else None)
        tagged = mode not in ('mixed', 'space', 'abandoned')
        value = 'west' if mode == 'unrelated' else 'TEST+Current' if mode == 'space' else 'TEST-Current'
        page.goto(ORIGIN + PLANNER + '?' + (T if tagged else 'service=painting') + '&filter=' + value)
        if mode == 'refused':
            page.locator('[data-reject]').click()
        if mode == 'gpc':
            require(page.evaluate('navigator.globalPrivacyControl===true'), 'missing-gpc')
        require('gclid' not in page.url and not issues, 'health')
        require(not reads and not page.evaluate(SNAPSHOT, target['queue'])['configs'], 'early-loader')
        require('TEST' not in page.evaluate('JSON.stringify(history.state)'), 'history-privacy')
        page.reload(wait_until='load')
        if mode not in ('mixed', 'space'):
            if mode in ('refused', 'gpc'):
                page.locator('#hfla-manage').click()
            page.locator('[data-accept]').click()
        allowed = mode == 'unrelated'
        if allowed:
            wait_javascript(page, "q => window[q]?.some(c=>c[0]==='config')", target['queue'])
        page.wait_for_timeout(190)
        snap = page.evaluate(SNAPSHOT, target['queue'])
        require(not issues and not snap['online'] and snap['form'] and snap['service'] == 'painting', 'page-health')
        require(not snap['private'] and snap.get('reads') is not False, 'identifier-visible')
        require(len(reads) == int(allowed) and
                snap['configs'] == ([target['measurement'], production.ADS] if allowed else []), 'loader-count')
    finally:
        ctx.close()


def main():
    target = destination()
    failures = 0
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(('127.0.0.1', 0))
        flags = ['--disable-background-networking', '--disable-sync', '--disable-component-update',
                 '--disable-extensions', '--no-pings', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
                 '--proxy-server=http://127.0.0.1:' + str(sink.getsockname()[1]), '--proxy-bypass-list=<-loopback>']
        with pw.chromium.launch(channel='chrome', args=flags) as browser:
            print('Offline Chrome', browser.version, flush=True)
            for view in SIZES:
                for mode in CASES:
                    try:
                        run(browser, target, view, mode)
                    except Exception as exc:
                        failures += 1
                        print('FAIL', view[0], mode, str(exc) if type(exc) is AssertionError else type(exc).__name__, flush=True)
    count = len(SIZES) * len(CASES)
    print('prechoice-reload', count - failures, '/', count)
    return int(bool(failures))


if __name__ == '__main__':
    raise SystemExit(main())
