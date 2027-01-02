"""Offline Chrome regressions for actual hash navigation and empty fragments."""
import socket
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
from address_isolation import (MIME, OBSERVER, ORIGIN, PLANNER, ROOT, SIZES, SNAPSHOT,
                               T, WIDGET, approved_file, destination, offline_policy, require, wait_javascript)
from c9consent import production

CASES = (
    ('functional-anchor', '&filter=west', 'availability', True),
    ('retained-query', '&filter=TEST-Current', 'availability', False),
    ('new-echo', '&filter=west', 'TEST-Current', False),
    ('bare-clean', '&filter=west#', None, True),
    ('bare-unsafe', '&filter=TEST-Current#', None, False),
)


def exercise(browser, target, view, tail, anchor, safe):
    width, height = view
    ctx = browser.new_context(offline=True, service_workers='block', accept_downloads=False,
                              viewport=dict(width=width, height=height), is_mobile=width < 768, has_touch=width < 768)
    ctx.set_default_timeout(5000)
    issues, reads = [], []

    def route(handler):
        req = handler.request
        try:
            require(req.method == 'GET', 'unexpected-method')
            if req.is_navigation_request():
                require(req.url.startswith(ORIGIN + '/') and urlsplit(req.url).path == PLANNER, 'navigation')
                return handler.fulfill(body=(ROOT / 'dist/plan-my-party/index.html').read_bytes(),
                                       content_type=MIME['.html'], headers={'content-security-policy': offline_policy(PLANNER)})
            if req.url == target['script']:
                reads.append(True)
                return handler.fulfill(body=OBSERVER, content_type=MIME['.js'])
            if req.url == WIDGET:
                return handler.fulfill(body='/* inert */', content_type=MIME['.js'])
            _, file = approved_file(req.url, ORIGIN)
            require(file.suffix != '.html', 'unexpected-document')
            return handler.fulfill(body=file.read_bytes(), content_type=MIME[file.suffix])
        except Exception:
            issues.append('unexpected-' + req.resource_type)
            return handler.abort('blockedbyclient')

    try:
        ctx.route('**/*', route)
        production.install_policy(ctx)
        ctx.route_web_socket('**/*', lambda ws: (issues.append('socket'), ws.close()))
        page = ctx.new_page()
        page.on('pageerror', lambda _: issues.append('script-error'))
        page.on('console', lambda event: issues.append('console-error') if event.type == 'error' else None)
        page.goto(ORIGIN + PLANNER + '?' + T + tail)
        require('gclid' not in page.url and not issues and not reads, 'landing')
        if anchor is not None:
            page.evaluate("""value => new Promise(resolve=>{
              addEventListener('hashchange',()=>resolve(true),{once:true});
              location.hash=value;
            })""", anchor)
        require(page.evaluate('location.href').endswith('#' + (anchor or '')), 'fragment-preserved')
        require('TEST' not in page.evaluate('JSON.stringify(history.state)'), 'history-privacy')
        page.reload(wait_until='load')
        page.locator('[data-accept]').click()
        if safe:
            wait_javascript(page, "q => window[q]?.some(c=>c[0]==='config')", target['queue'])
        page.wait_for_timeout(190)
        snap = page.evaluate(SNAPSHOT, target['queue'])
        require(not issues and not snap['online'] and snap['form'] and snap['service'] == 'painting', 'page-health')
        require(not snap['private'] and snap.get('reads') is not False, 'identifier-visible')
        require(len(reads) == int(safe) and
                snap['configs'] == ([target['measurement'], production.ADS] if safe else []), 'loader-count')
    finally:
        ctx.close()


def main():
    target = destination()
    failed = 0
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(('127.0.0.1', 0))
        flags = ['--disable-background-networking', '--disable-sync', '--disable-component-update',
                 '--disable-extensions', '--no-pings', '--disable-quic', '--host-resolver-rules=MAP * ~NOTFOUND',
                 '--proxy-server=http://127.0.0.1:' + str(sink.getsockname()[1]), '--proxy-bypass-list=<-loopback>']
        with pw.chromium.launch(channel='chrome', args=flags) as browser:
            print('Offline Chrome', browser.version, flush=True)
            for view in SIZES:
                for name, *case in CASES:
                    try:
                        exercise(browser, target, view, *case)
                    except Exception as exc:
                        failed += 1
                        print('FAIL', view[0], name, str(exc) if type(exc) is AssertionError else type(exc).__name__, flush=True)
    count = len(SIZES) * len(CASES)
    print('fragment-reload', count - failed, '/', count)
    return int(bool(failed))


if __name__ == '__main__':
    raise SystemExit(main())
