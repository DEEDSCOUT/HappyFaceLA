"""Qualify immutable Preview assets with the real Pages handlers in local workerd.

Build with HFLA_CPF_PRODUCTION_GOOGLE=approved. Run with --local first. For
the release proof use --preview https://<8hex>.happyfacesla.pages.dev --sha
<full git SHA>. The controller can only GET pinned public static artifacts.
Preview's production adapter is intentionally absent. Cross-check its shared
consent code and all planner assets against the local release, and insert only
the production build's consent/transport tag and corresponding CSP in memory.
No hosted API request, third-party traffic, credential or contact data.
"""
import argparse
import json
import re
import socket
import subprocess
import sys
from hashlib import sha256
from http.client import HTTPSConnection
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright
import planner_parent as pp
from c9consent import production
from planner_parent import ORIGIN, PLANNER, ROOT, SERVICE, require

TAG = re.compile(rb'<script\b[^>]*\bdata-cpf-mode="([^"]+)"[^>]*>(.*?)</script>', re.S)
STATIC = re.compile(r"/(?:_astro/|images/|favicon)[A-Za-z0-9_./-]+\.(?:js|css|woff2?|png|webp|jpe?g|avif|svg|ico)")
ORIGIN_POLICY = """
window.__verifiedPaths = [];
const observeFetch = window.fetch;
window.fetch = function(url, options) {
  const path = new URL(url, location.origin).pathname;
  if (['/api/quote-request','/api/conversion-handoff'].includes(path)) {
    window.__verifiedPaths.push([path, options.mode, options.referrerPolicy]);
  }
  return observeFetch.apply(this, arguments);
};
"""


class Bundle:
    def __init__(self, preview, commit):
        self.origin, self.commit, self.static = preview, commit, {}
        if preview:
            require(re.fullmatch(r'https://[a-f0-9]{8}\.happyfacesla\.pages\.dev', preview), "host")
            require(commit and re.fullmatch('[a-f0-9]{40}', commit), "sha")
            def git(*args):
                return subprocess.check_output(['git', *args], cwd=ROOT, stderr=subprocess.DEVNULL).decode().strip()
            require(git('rev-parse', 'HEAD') == commit and not git('status', '--porcelain'), "worktree")
            manifest = json.loads((ROOT / 'dist/build-manifest.json').read_text('utf8'))
            require(manifest['gitCommit'] == commit, "build-identity")

    def get(self, path):
        doc = path in (SERVICE, PLANNER)
        require((doc or STATIC.fullmatch(path)) and '..' not in path and '//' not in path, "static-scope")
        if path in self.static:
            return self.static[path]
        conn = HTTPSConnection(urlsplit(self.origin).hostname, timeout=20)
        try:
            conn.request('GET', path, headers={'Accept-Encoding': 'identity'})
            r = conn.getresponse()
            require(r.status == 200 and r.getheader('Location') is None, "unexpected-static-response")
            if doc:
                require(r.getheader('X-HFLA-Release') == self.commit, "revision")
                require("script-src" in r.getheader('Content-Security-Policy', ''), "preview-csp")
            raw = r.read(8_388_609)
            require(0 < len(raw) <= 8_388_608, 'static-size')
            self.static[path] = raw
            return raw
        finally:
            conn.close()

    def asset(self, url, file):
        local = file.read_bytes()
        if not self.origin:
            return local
        raw = self.get(urlsplit(url).path)
        require(sha256(raw).digest() == sha256(local).digest(), 'asset-mismatch')
        return raw

    def documents(self, target):
        docs = production.documents(target)
        if not self.origin:
            return docs
        for path, (local, policy) in docs.items():
            raw = self.get(path)
            first, = TAG.finditer(raw)
            second, = TAG.finditer(local)
            require(first[1] == b'off' and second[1] == b'production', 'measurement-modes')
            # Git checkouts can differ in CRLF vs LF. Compare the entire
            # source and wrapper, never a substring or a mode flag alone.
            consent = (ROOT / 'src/measurement/consent.js').read_text('utf8').encode()
            transport = (ROOT / 'src/measurement/google-transport.js').read_text('utf8').encode()
            expected = b'(() => {\n' + transport + b'\n' + consent + b'\n})();'
            require(first[2].replace(b'\r\n', b'\n') == consent and
                    second[2].replace(b'\r\n', b'\n') == expected, 'consent-program')
            # Only the environment-specific script differs. Never run a hosted
            # program at the trusted synthetic origin unless it matches the pin.
            paired = raw[:first.start()] + second[0] + raw[first.end():]
            require(paired == local, 'html-mismatch')
            docs[path] = (paired, policy)
        return docs


def exercise(ctx, bundle, target, docs, mobile, marker):
    granted = marker != 'denied'
    pp.TOUCH.clear()
    pp.TOUCH.update(utm_source='Google', utm_medium='cpc', utm_campaign='testparty',
                    utm_term='safeterm', utm_content='hero_a')
    pp.TOUCH[marker if granted else 'gclid'] = 'TEST-PLANNER'
    ctx.add_init_script("(() => {" + ORIGIN_POLICY + "})();")
    states = []
    with pp.local_handlers(workerd=True) as send:
        def bridge(path, headers, body, blocked):
            result = send(path, headers, body, blocked)
            states.append(result['audit'])
            return result
        pp.walkthrough(ctx, bridge, target, docs, read_asset=bundle.asset, mobile=mobile, granted=granted,
                       entry=SERVICE if marker == 'gbraid' else PLANNER)
    page, = ctx.pages
    expected = [pp.QUOTE, pp.CLAIM] if granted else [pp.QUOTE]
    require(page.evaluate('window.__verifiedPaths') == [[path, 'same-origin', 'strict-origin']
                                                         for path in expected], 'wire-policy')
    counts = states[-1]
    require(all(x['egress'] == 0 for x in states), 'egress')
    require(counts['receipts'] == counts['quotes'] == 1, 'receipt-count')
    require(counts['issued'] == counts['accepted'] == int(granted), 'handoff-count')
    require(counts['replayRejected'] == granted, 'replay')
    require(counts['attribution'] == (sorted(pp.TOUCH) if granted else []), 'attribution')
    # Also assert the effective event path after the browser replay attempt.
    commands = page.evaluate("q=>Array.from(window[q]||[], c=>Array.from(c))", target["queue"])
    emitted = [c for c in commands if c[:2] == ['event', 'hfla_quote_submit']]
    require(len(emitted) == int(granted), 'dispatch-count')
    if emitted:
        require(emitted[0][2].get('page_location', commands[5][2]['page_location']) == ORIGIN + PLANNER,
                'conversion-path')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--preview')
    mode.add_argument('--local', action='store_true')
    parser.add_argument('--sha')
    args = parser.parse_args()
    target = pp.destination()
    bundle = Bundle(args.preview, args.sha)
    docs = bundle.documents(target)
    # Page routes only use local bytes or a private pipe. WebKit cannot
    # fulfill intercepted documents in offline emulation. Use a closed proxy
    # for both engines, block service workers and reject every other URL.
    with socket.socket() as sink, sync_playwright() as pw:
        sink.bind(('127.0.0.1', 0))
        proxy = {'server': 'http://127.0.0.1:' + str(sink.getsockname()[1])}
        for engine, mobile in [(pw.chromium, False), (pw.webkit, True)]:
            with engine.launch(proxy=proxy) as browser:
                for marker in ('gclid', 'gbraid', 'wbraid', 'denied'):
                    ctx = browser.new_context(service_workers='block', accept_downloads=False,
                        viewport=dict(width=390, height=844) if mobile else dict(width=1440, height=940),
                        has_touch=mobile, is_mobile=mobile, timezone_id='America/Los_Angeles')
                    ctx.set_default_timeout(10000)
                    try:
                        exercise(ctx, bundle, target, docs, mobile, marker)
                        print('PASS', engine.name, marker, flush=True)
                    finally:
                        ctx.close()
    if args.preview:
        require(any(k.endswith('.js') for k in bundle.static), 'missing-compiled-bundle')
    print('PASS', args.sha or 'local', 'static GETs', len(bundle.static),
          '6 unique claims and queue events, 6 rejected replays, 2 denials, zero external delivery')


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        label = str(exc) if type(exc) is AssertionError and re.fullmatch('[a-z-]{1,60}', str(exc)) else type(exc).__name__
        sys.exit('FAIL isolated qualification: ' + label)
