// Compare V1 and the inert V2 visual build against the same public site contract.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { parse } from 'parse5';
import {policyForHtml} from '../../scripts/compile-csp.mjs';

const dist = file => readFileSync('dist/'+file, 'utf8');
const mode = process.argv[2] ?? 'v2';
assert.ok(['v1','v2'].includes(mode));
const origin = 'https://happyfacesla.com';
const excluded = new Set(['/404.html', '/booking-confirmed/', '/share-your-experience/',
  '/corporate-event-face-painting-los-angeles/', '/school-festival-face-painting-los-angeles/']);
const indexed = [];
const lead = '/api/lead', quote = '/api/quote-request';
const expectedForms = new Map([
  ['/plan-my-party/', [lead, quote]], ['/contact/', [lead]], ['/packages/', [lead]],
  ['/pricing/', [lead]], ['/hire-face-painter-los-angeles/', [quote]],
  ['/kids-birthday-party-entertainment-los-angeles/', [lead]],
  ['/corporate-event-face-painting-los-angeles/', [lead]],
  ['/school-festival-face-painting-los-angeles/', [lead]],
  ['/share-your-experience/', ['/api/testimonial']],
]);
const files = readdirSync('dist',{recursive:true}).filter(f=>f.endsWith('.html'));
function checkTimeSelects(form, route) {
  const controls = [];
  function collect(node) {
    const attrs = Object.fromEntries((node.attrs ?? []).map(a => [a.name, a.value]));
    assert.ok(node.tagName !== 'input' || attrs.type?.toLowerCase() !== 'time', route);
    if (['startTime', 'endTime'].includes(attrs.name)) controls.push([node, attrs.name]);
    for (const child of node.childNodes ?? []) collect(child);
  }
  collect(form);
  assert.deepEqual(controls.map(([, name]) => name), ['startTime', 'endTime'], route);
  for (const [select, name] of controls) {
    assert.equal(select.tagName, 'select', route);
    assert.equal(select.parentNode.tagName, 'label', route);
    const start = name === 'startTime';
    const expected = [['', start ? 'Select start time' : 'Select end time']];
    for (let m = start ? 420 : 450; m <= (start ? 1380 : 1410); m += 15) {
      const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0');
      expected.push([String(h).padStart(2, '0') + ':' + mm,
        (h % 12 || 12) + ':' + mm + (h >= 12 ? ' PM' : ' AM')]);
    }
    const options = select.childNodes.filter(n => n.tagName === 'option');
    assert.deepEqual(options.map(option => {
      assert.ok(!option.attrs.some(a => a.name === 'selected'), route);
      return [option.attrs.find(a => a.name === 'value')?.value, option.childNodes[0].value];
    }), expected, route + ' ' + name);
  }
}
const headers = dist('_headers');
let forms=0, v2=0, planner=0, areas=0, reviews=0;
for(const file of files) {
  const html=dist(file), route='/'+file.replaceAll('\\','/').replace(/(^|\/)index\.html$/,'$1');
  const csp=policyForHtml(html);
  assert.ok(headers.includes(route+'\n  Content-Security-Policy: '+csp),route);
  const actions = [], robots = [], canonicals = [];
  const visit=node=>{
    const props=Object.fromEntries((node.attrs||[]).map(a=>[a.name,a.value]));
    assert.equal('formmethod' in props||'formaction' in props,false);
    if(node.tagName==='meta' && props.name==='robots') robots.push(props.content.replaceAll(' ',''));
    if(node.tagName==='link' && props.rel==='canonical') canonicals.push(props.href);
    if(route==='/services/' && node.tagName==='meta') assert.notEqual(props['http-equiv']?.toLowerCase(),'refresh');
    if(node.tagName==='form') {
      forms++;
      assert.equal(props.method,'post');
      actions.push(props.action);
      if(props.action==='/api/testimonial'){reviews++;assert.ok(!('data-intake-v2' in props))}
      else if(mode==='v1') {
        assert.ok(!('data-intake-v2' in props) && !('data-demo' in props),route);
        assert.ok(csp.includes("form-action 'self'"),route);
      }
      else {
        assert.ok(['/api/lead','/api/quote-request'].includes(props.action));
        assert.ok('data-intake-v2' in props && 'data-demo' in props);
        checkTimeSelects(node, route);
        assert.ok(csp.includes("form-action 'none'"));v2++;
        if('data-planner' in props){assert.equal(route,'/plan-my-party/');planner++}
      }
    }
    for(const child of node.childNodes||[])visit(child);
  };
  visit(parse(html));
  assert.deepEqual(actions.sort(), expectedForms.get(route) ?? [], route);
  if(route.startsWith('/service-areas/')) {
    assert.deepEqual(robots, ['noindex,nofollow'], route);
    areas++;
  } else if(!excluded.has(route)) {
    indexed.push(origin + route);
    assert.deepEqual(canonicals, [origin + route], route);
  }
  if(route==='/services/') assert.deepEqual(robots, ['index,follow'], route);
}
const locs = file => [...dist(file).matchAll(/<loc>([^<]+)<\/loc>/g)].map(m=>m[1]);
assert.deepEqual(locs('sitemap-index.xml'), [origin+'/sitemap-0.xml']);
assert.deepEqual(locs('sitemap-0.xml').sort(), indexed.sort());
assert.deepEqual([files.length,forms,areas,reviews,indexed.length,new Set(indexed).size],[32,10,8,1,19,19]);
assert.deepEqual([v2,planner], mode==='v2' ? [9,1] : [0,0]);
console.log('PASS',mode,'32 route CSPs, 10 POST (9 intake on 8 routes, 1 testimonial), 8 excluded areas, 19 canonical sitemap URLs');
