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
const port = 4372;
const host = '127.0.0.1:' + port;
const origin = 'http://'+host;
const db = createDb();
db.sql.exec(await readFile(new URL('../migrations/d1/0001_d1_availability_source.sql', import.meta.url), 'utf8'));
const env = Object.freeze({ AVAILABILITY_D1:db });
const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; worker-src 'none'";
const handlers = new Map([['/api/lead',direct],['/api/quote-request',quote],['/api/create-checkout-session',checkout]]);
const mime = {'.css':'text/css','.html':'text/html; charset=utf-8','.js':'text/javascript','.webp':'image/webp','.avif':'image/avif','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml','.woff':'font/woff','.woff2':'font/woff2','.ico':'image/x-icon','.xml':'application/xml','.txt':'text/plain'};
globalThis.fetch = async () => {throw new Error('No outbound network in preview');};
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
      res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    if(!['GET','HEAD'].includes(req.method))return stop(405);
    const path=decodeURIComponent(url.pathname);
    if(!/^\/[a-zA-Z0-9_./ ()-]*$/.test(path)||path.includes('..'))return stop(404);
    const target=resolve(dist,'.'+path+(path.endsWith('/')?'index.html':''));
    const ext=extname(target);
    if(!target.startsWith(dist)||!target.includes(sep)||!Object.hasOwn(mime,ext))return stop(404);
    let data=await readFile(target);
    if(ext==='.html'){
      // Preview-only visual warning. Prevent outbound navigation and
      // third-party scripts, including real click-to-call or review links.
      data=data.toString('utf8')
        .replace(/<script\b[^>]*src=["'](?:https?:)?\/\/[^>]+>[\s\S]*?<\/script>/gi,'')
        .replace(/(<a\b[^>]*?href=)["'](?:https?:|tel:|mailto:|sms:|\/\/)[^"']*["']/gi,'$1"#preview-only"')
        .replace(/<body([^>]*)>/i,'<body$1><aside id="preview-only" style="background:#173446;color:white;padding:8px;text-align:center;font:600 14px system-ui">LOCAL PREVIEW · Synthetic details only · No delivery, booking or payment</aside>');
    }
    res.setHeader('content-type',mime[ext]);res.end(data);
  }catch{stop(404);}
});
server.listen(port,'127.0.0.1',()=>console.log('Happy Faces LA local preview '+origin+'/plan-my-party/'));
