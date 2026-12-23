// Sanity checks for the inert visual build; no network or provider bindings.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from 'parse5';
import {policyForHtml} from '../../scripts/compile-csp.mjs';

const dist = file => readFileSync('dist/'+file, 'utf8');
const files = readdirSync('dist',{recursive:true}).filter(f=>f.endsWith('.html'));
const headers = dist('_headers');
let forms=0, v2=0, planner=0, areas=0, reviews=0;
for(const file of files) {
  const html=dist(file), route='/'+file.replaceAll('\\','/').replace(/(^|\/)index\.html$/,'$1');
  const csp=policyForHtml(html);
  assert.ok(headers.includes(route+'\n  Content-Security-Policy: '+csp),route);
  const visit=node=>{
    const props=Object.fromEntries((node.attrs||[]).map(a=>[a.name,a.value]));
    assert.equal('formmethod' in props||'formaction' in props,false);
    if(node.tagName==='meta' && props.name==='robots' && route.startsWith('/service-areas/')) {
      assert.equal(props.content.replaceAll(' ',''),'noindex,nofollow');areas++;
    }
    if(node.tagName==='form') {
      forms++;
      assert.equal(props.method,'post');
      if(props.action==='/api/testimonial'){reviews++;assert.ok(!('data-intake-v2' in props))}
      else {
        assert.ok(['/api/lead','/api/quote-request'].includes(props.action));
        assert.ok('data-intake-v2' in props && 'data-demo' in props);
        assert.ok(csp.includes("form-action 'none'"));v2++;
        if('data-planner' in props){assert.equal(route,'/plan-my-party/');planner++}
      }
    }
    for(const child of node.childNodes||[])visit(child);
  };
  visit(parse(html));
}
const urls = [...dist('sitemap-0.xml').matchAll(/<loc>([^<]+)<\/loc>/g)].map(m=>m[1]);
assert.deepEqual([files.length,forms,v2,planner,areas,reviews,urls.length,new Set(urls).size],[33,11,10,1,8,1,20,20]);
assert.ok(!urls.some(u=>u.includes('/service-areas/')));
console.log('PASS 33 route CSPs, 10 isolated V2, one testimonial, 11 POST, 8 noindex, 20 sitemap');
