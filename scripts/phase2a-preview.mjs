// Local owner review only. This server has no real bindings and no outbound
// transport. Keep it on loopback. Restart to clear all simulated receipts.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from './phase2a-db.mjs';
import { onRequest as direct } from '../functions/api/lead.ts';
import { onRequest as quote } from '../functions/api/quote-request.ts';
import { onRequestPost as eligibility } from '../functions/api/booking-eligibility.ts';
import { onRequest as checkout } from '../functions/api/create-checkout-session.ts';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const port = 4382;
const host = '127.0.0.1:' + port;
const origin = 'http://'+host;
const db = createDb();
db.sql.exec(await readFile(new URL('../migrations/d1/0001_d1_availability_source.sql', import.meta.url), 'utf8'));
// Test provider is confined to this Node process. Never load user credentials.
const env = Object.freeze({ AVAILABILITY_D1: db, TURNSTILE_HOSTNAME: '127.0.0.1', TURNSTILE_SECRET_KEY: crypto.randomUUID() });
const tokens = new Map();
const badge = '<aside id="preview-only" style="background:#113544;color:white;padding:9px 12px;text-align:center;font:600 13px/1.5 system-ui;letter-spacing:.02em">LOCAL PREVIEW · Synthetic details only · No external delivery <span style="color:#9ef3e1">/ Turnstile simulation</span></aside>';
const widget = `
  window.turnstile = {
    render(element, options) {
      const status = document.createElement('small');
      status.textContent = 'Turnstile · local verification only';
      status.style.cssText = 'display:block;border:1px solid #397763;padding:10px;color:#135d47;background:#edfff7;border-radius:8px';
      element.replaceChildren(status);
      setTimeout(() => options.callback(options.action + '.' + crypto.randomUUID()), 700);
      return 'local-only';
    },
    remove() {}
  };`;
// The in-process widget ignores the site key. Supply a conspicuous non-key
// on loopback only, even after a clean build with no provider configuration.
const markup = html => html
  .replace(/<div data-turnstile(?=[\s>])(?: data-sitekey="[^"]*")?/g,
    '<div data-turnstile data-sitekey="local-simulation"')
  .replace(/<script\b[^>]*src=["'](?:https?:)?\/\/[^>]+>[\s\S]*?<\/script>/gi, '')
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, tag => tag.includes('clarity.ms') ? '' : tag)
  .replace(/(<a\b[^>]*?href=)["'](?:https?:|tel:|mailto:|sms:|\/\/)[^"']*["']/gi,'$1"#preview-only"')
  .replace(/<link\b[^>]*rel=["'](?:preconnect|dns-prefetch)["'][^>]*>/gi,'')
  .replace(/<body([^>]*)>/i, '<body$1>'+badge+'<script src="/__local-widget.js"></script>');
const headerText = await readFile(resolve(dist, '_headers'), 'utf8');
const hashes = headerText.match(/'sha256-[\w+/=]+'/g);
if (!hashes?.length) throw Error('Build the local site before starting the preview');
const csp = "default-src 'self'; script-src 'self' "+hashes.join(' ')+"; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; worker-src 'none'";
const handlers = new Map([['/api/lead',direct],['/api/quote-request',quote],['/api/create-checkout-session',checkout]]);
const mime = {'.css':'text/css','.html':'text/html; charset=utf-8','.js':'text/javascript','.webp':'image/webp','.avif':'image/avif','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2','.ico':'image/x-icon','.xml':'application/xml','.txt':'text/plain'};
globalThis.fetch = async (url, init) => {
  if (url !== 'https://challenges.cloudflare.com/turnstile/v0/siteverify' || init?.method !== 'POST')
    throw new Error('No outbound network in preview');
  const fields = new URLSearchParams(init.body);
  const token = fields.get('response') || '';
  const action = token.split('.')[0];
  const success = fields.get('secret') === env.TURNSTILE_SECRET_KEY &&
    /^intake_(?:lead|quote)\.[a-f0-9-]{36}$/.test(token) && !tokens.has(token);
  if (success) {
    if (tokens.size >= 256) tokens.delete(tokens.keys().next().value);
    tokens.set(token, true);
  }
  return Response.json({success, action, hostname:env.TURNSTILE_HOSTNAME});
};
const server = createServer(async (req,res) => {
  res.setHeader('cache-control','no-store');
  res.setHeader('x-robots-tag','noindex, nofollow');
  res.setHeader('content-security-policy',csp);
  res.setHeader('referrer-policy','strict-origin');
  res.setHeader('x-content-type-options','nosniff');
  function stop(status) {res.writeHead(status);res.end();}
  try{
    if(req.headers.host!==host || !req.url.startsWith('/') || req.url.startsWith('//'))return stop(403);
    const url=new URL(req.url,origin);
    if(url.origin!==origin)return stop(403);
    if(url.pathname==='/__local-widget.js' && req.method==='GET'){
      res.setHeader('content-type','text/javascript; charset=utf-8');
      res.end(widget);return;
    }
    if(url.pathname.startsWith('/api/')){
      if(req.method!=='POST'||url.search||req.headers.origin!==origin)return stop(403);
      if(!handlers.has(url.pathname)&&url.pathname!=='/api/booking-eligibility')return stop(404);
      let size=0; const chunks=[];
      for await (const chunk of req) {
        size+=chunk.length;
        if(size>65536)return stop(413);
        chunks.push(chunk);
      }
      const request=new Request(url,{method:'POST', headers:{origin,'content-type':req.headers['content-type']||'','sec-fetch-site':'same-origin'}, body:Buffer.concat(chunks)});
      const response=url.pathname==='/api/booking-eligibility'?
        await eligibility({request,env}):
        await handlers.get(url.pathname)({request,env});
      res.setHeader('content-type',response.headers.get('content-type')||'application/json');
      res.writeHead(response.status);
      if (response.headers.get('content-type')?.includes('text/html')) res.end(markup(await response.text()));
      else res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    if(!['GET','HEAD'].includes(req.method))return stop(405);
    const path=decodeURIComponent(url.pathname);
    if(!/^\/[a-zA-Z0-9_./ ()-]*$/.test(path)||path.includes('..'))return stop(404);
    const target=resolve(dist,'.'+path+(path.endsWith('/')?'index.html':''));
    const ext=extname(target);
    if(!target.startsWith(dist)||!target.includes(sep)||!Object.hasOwn(mime,ext))return stop(404);
    let data=await readFile(target);
    if(ext==='.html'){
      data=markup(data.toString('utf8'));
    }
    res.setHeader('content-type',mime[ext]);res.end(data);
  }catch{stop(404);}
});
server.listen(port,'127.0.0.1',()=>console.log('Happy Faces LA local preview '+origin+'/plan-my-party/'));
