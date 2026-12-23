"""Wire-test the real fetch options in both engines. All requests terminate on loopback."""
import json
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from playwright.sync_api import sync_playwright

# Extract request options from the actual first-party transports. Discard request bodies.
SOURCE = """
import {site,granted} from './tests/wave4-browser-fixture.mjs';
import {submitWithTimeout} from './src/lib/forms/client.ts';
import {submitOutcomeMeasurementBrowserRoute} from './src/lib/outcome-measurement/browser-route.ts';
const requests=[];
const id='lead_'+'a'.repeat(28);
globalThis.fetch=async function capture(path,{method,headers,mode,referrerPolicy,redirect,credentials}){
  requests.push({path,options:{method,headers,mode,referrerPolicy,redirect,credentials}});
  return Response.json(granted(id));
};
await submitOutcomeMeasurementBrowserRoute({routeId:'PLAN_MY_PARTY',fetchImpl:submitWithTimeout,basePayload:{}});
const p=site(undefined,globalThis.fetch).open('/plan-my-party/');
p.accept();
if(!await p.m.finish('PLAN_MY_PARTY',{ok:true,received:true,persisted:true,duplicate:false,
 conversion_eligible:true,lead_id:id,leadId:id,website_lead_id:id,conversion_permit:crypto.randomUUID()},
 'hfla_quote_submit')) throw Error('Missing fixture claim');
console.log(JSON.stringify(requests));
"""
options = json.loads(subprocess.check_output(
    ['node', '--experimental-strip-types', '--input-type=module', '-e', SOURCE],
    cwd=Path(__file__).resolve().parents[2], timeout=15))
paths = ['/api/quote-request', '/api/conversion-handoff']
assert [r['path'] for r in options] == paths


class Probe(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/html')
        self.end_headers()
        self.wfile.write(b'<title>Loopback fixture</title>')

    def do_POST(self):
        assert self.path in paths
        same = self.headers.get('Origin') == base
        clean = self.headers.get('Referer') in (None, base + '/')
        self.send_response(204 if same and clean else 403)
        self.end_headers()


with ThreadingHTTPServer(('127.0.0.1', 0), Probe) as server, sync_playwright() as pw:
    base = 'http://127.0.0.1:' + str(server.server_port)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        for engine in (pw.webkit, pw.chromium):
            with engine.launch() as browser:
                for mobile in (True, False):
                    page = browser.new_page(is_mobile=mobile)
                    page.goto(base + '/plan-my-party/?private=fixture')
                    for req in options:
                        opts = req['options']
                        assert opts['referrerPolicy'] == 'strict-origin' and opts['mode'] == 'same-origin'
                        result = page.evaluate("""async ({path,options})=>{
                            const send=policy=>fetch(path,{...options,body:'{}',referrerPolicy:policy}).then(r=>r.status);
                            return [await send('no-referrer'),await send(options.referrerPolicy)];
                        }""", req)
                        assert result[1] == 204
                        print(engine.name, 'mobile' if mobile else 'desktop', req['path'], 'old/new guard', *result)
                    page.close()
    finally:
        server.shutdown()
