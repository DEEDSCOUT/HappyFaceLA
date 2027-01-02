// Both npm run build and npm run verify:release compile the final Pages headers.
// For a Worker, call policyForHtml on the final, unmodified HTML response bytes.
import {createHash} from 'node:crypto';
import {readFileSync, writeFileSync, existsSync, readdirSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parse} from 'parse5';
import {approvedDestination} from '../src/measurement/destination.mjs';

const hash = text => "'sha256-" + createHash('sha256').update(text).digest('base64') + "'";
const challenges = 'https://challenges.cloudflare.com';
let reviewed;

export function policyForHtml(html) {
  const scripts = new Set(["'self'"]), styles = new Set(["'self'"]), connections = new Set(["'self'"]);
  const tree = parse(String(html));
  const frames = new Set(), images = new Set(["'self'", 'data:']);
  let mode;
  let visualDemo = false;
  function visit(node, inV2Form = false) {
    const attrs = Object.fromEntries((node.attrs || []).map(a => [a.name,a.value]));
    if (Object.keys(attrs).some(k=>/^on[a-z]+$/i.test(k))) throw Error('Inline listener is not permitted');
    if (node.tagName === 'form') inV2Form = 'data-intake-v2' in attrs;
    if (inV2Form && node.tagName === 'form' && 'data-demo' in attrs) visualDemo = true;
    if (inV2Form && node.tagName === 'div' && 'data-challenge' in attrs && attrs['data-sitekey']?.trim()) {
      scripts.add(challenges);
      frames.add(challenges);
    }
    if (node.tagName === 'script' || node.tagName === 'style') {
      if ('data-cpf-mode' in attrs) {
        if (mode) throw Error('Duplicate measurement bootstrap');
        mode = attrs['data-cpf-mode'];
        if (mode === 'production') {
          const target = reviewed ??= approvedDestination();
          if (attrs['data-script'] !== target.script || attrs['data-queue'] !== target.queue ||
              attrs['data-measurement'] !== target.measurement) throw Error('Wrong destination');
          const manager = new URL(target.script).origin;
          const ads = 'https://www.googleadservices.com', google = 'https://www.google.com';
          for (const origin of [manager, ads, google]) scripts.add(origin);
          frames.add(manager);
          connections.add(target.collector + '/g/collect');
          connections.add('https://analytics.google.com/g/collect');
          connections.add('https://stats.g.doubleclick.net/g/collect');
          for (const origin of [manager, ads, google, 'https://googleads.g.doubleclick.net',
            'https://pagead2.googlesyndication.com']) {
            connections.add(origin);
            images.add(origin);
          }
          connections.add('https://ad.doubleclick.net');
        } else if (!['off','capture'].includes(mode) || attrs['data-script'] || attrs['data-queue']) {
          throw Error('Unexpected external bootstrap');
        }
      }
      if (attrs.src && !/^\/(?!\/)/.test(attrs.src)) throw Error('Non-local script in compiled HTML');
      if (!attrs.src && !['application/json','application/ld+json'].includes(attrs.type)) {
        const text = node.childNodes.map(c=>c.value).join('');
        if (text) (node.tagName==='script'?scripts:styles).add(hash(text));
      }
    }
    for (const child of node.childNodes || []) visit(child, inV2Form);
  }
  visit(tree);
  return [
    "default-src 'self'", "base-uri 'none'", "object-src 'none'", visualDemo ? "form-action 'none'" : "form-action 'self'",
    "frame-ancestors 'none'", "frame-src " + (frames.size ? [...frames].join(' ') : "'none'"),
    "img-src " + [...images].join(' '),
    "style-src " + [...styles].join(' '), "style-src-attr 'unsafe-inline'",
    "script-src " + [...scripts].join(' '), "script-src-attr 'none'",
    "connect-src " + [...connections].join(' '),
  ].join('; ');
}

export function compileHeaders(dir) {
  const headerPath=join(dir,'_headers');
  const marker='# Generated route policies (compile-csp.mjs)';
  const previous=existsSync(headerPath)?readFileSync(headerPath,'utf8'):'';
  const base=previous.split(marker)[0].trimEnd();
  if (/^\s*Content-Security-Policy:/im.test(base)) throw Error('Existing CSP requires explicit integration');
  const {gitCommit} = JSON.parse(readFileSync(join(dir,'build-manifest.json'),'utf8'));
  if (typeof gitCommit !== 'string' || !/^[a-f0-9]{40}$/.test(gitCommit) ||
      /^\s*(?:!\s*)?X-HFLA-Release\b/im.test(base)) throw Error('Missing or conflicting release identity');
  const release='  X-HFLA-Release: '+gitCommit;
  const html=readdirSync(dir,{recursive:true}).filter(f=>f.endsWith('.html')).sort();
  if (!html.length || html.length>100) throw Error('Unexpected route count');
  const rows=[base,marker];
  const rules=new Set();
  const append=(route,csp)=>{
    if (rules.has(route) || rules.size>=100) throw Error('Duplicate or excess Pages rule');
    rules.add(route);
    rows.push(route,csp,release);
  };
  for (const path of html) {
    const url='/'+path.replaceAll('\\','/').replace(/(^|\/)index\.html$/,'$1');
    const policy=policyForHtml(readFileSync(join(dir,path),'utf8'));
    const row='  Content-Security-Policy: '+policy;
    if (row.length>2000) throw Error('Header too long at '+url);
    append(url,row);
    // Pages normalizes /404.html to its extensionless canonical URL.
    if (url === '/404.html') append('/404',row);
  }
  writeFileSync(headerPath,rows.join('\n').trim()+'\n');
  return {routes:html.length, output:headerPath};
}

if (process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(compileHeaders(process.argv[2] || 'dist')));
}
