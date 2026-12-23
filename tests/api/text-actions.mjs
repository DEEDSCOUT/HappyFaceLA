// Check the rendered site in each flag state, including slots, page-specific overrides and fallback links.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'parse5';

const mode = process.argv[2];
assert.ok(['v1', 'v2'].includes(mode));
const sms = 'sms:+13108002860';
const phone = '(310) 800-2860';
const attr = (el, key) => el.attrs?.find(a => a.name === key)?.value;
const children = node => node.childNodes || [];
const skip = node => ['script', 'style'].includes(node.tagName);
function* elements(node) {
  if (node.tagName) yield node;
  for (const child of children(node)) yield* elements(child);
}
function content(node) {
  return skip(node) ? '' : node.value ?? children(node).map(content).join('');
}
const label = node => content(node).replace(/\s+/g, ' ').trim();
const files = readdirSync('dist', {recursive:true}).filter(f => f.endsWith('.html'));
assert.equal(files.length, 33);
let choices = 0, schemaPhones = 0, bars = 0, links = 0;
for (const file of files) {
  const root = parse(readFileSync(join('dist', file), 'utf8'));
  const path = '/' + file.replaceAll('\\','/').replace(/(^|\/)index\.html$/, '$1');
  const nodes = [...elements(root)];
  const visible = label(nodes.find(n => n.tagName === 'body'));
  assert.doesNotMatch(visible, /\bcall(?:s|ing)?\b|\bby phone\b/i, path);
  for (const el of nodes) {
    const href = attr(el,'href')?.trim() || '';
    assert.doesNotMatch(href, /^tel\s*:/i, path);
    assert.notEqual(attr(el,'data-track-event'), 'phone_click', path);
    for (const key of ['aria-label','title','alt','placeholder']) {
      assert.doesNotMatch(attr(el,key) || '', /\bcall(?:s|ing)?\b/i, path);
    }
    if (/^sms:/i.test(href)) {
      links++;
      assert.equal(href, sms, path);
      assert.equal(attr(el,'data-track-event'), 'sms_click', path);
      assert.ok(['Text','Text us','Text '+phone].includes(label(el)),path);
      const group = [...elements(el.parentNode)];
      assert.equal(group.filter(a => attr(a,'href') === sms).length,1,path);
      assert.ok(label(el.parentNode).split(phone).length <= 2, path);
    }
    if (attr(el,'data-mobile-actions') !== undefined) {
      const actions = [...elements(el)].filter(a => a.tagName === 'a' || a.tagName === 'button');
      assert.deepEqual(actions.map(a => [attr(a,'href'),label(a)]),
        [[sms,'Text'],['/plan-my-party/','Plan My Party']], path);
      bars++;
    }
    if (attr(el,'name') === 'preferredContactMethod') {
      const opts = children(el).filter(n => n.tagName === 'option' && attr(n,'value'));
      assert.deepEqual(opts.map(n => [attr(n,'value'),label(n)]).sort(),
        [['email','Email'],['text','Text']], path);
      choices++;
    }
    if (attr(el,'type') === 'application/ld+json') {
      JSON.parse(el.childNodes[0].value, (key, value) => {
        if (key === 'telephone') {
          assert.equal('sms:'+value, sms, path);
          schemaPhones++;
        }
        return value;
      });
    }
  }
  if (path === '/booking-confirmed/') continue;
  const header = nodes.find(n => n.tagName === 'header');
  const top = [...elements(header)].filter(a => attr(a,'href') === sms);
  assert.equal(top.length, 1, path);
  const hire = path === '/hire-face-painter-los-angeles/';
  assert.equal(label(top[0]), hire ? 'Text us' : 'Text '+phone, path);
  const hero = nodes.find(n=>n.tagName==='main');
  const firstSection = [...elements(hero)].find(n=>n.tagName==='section');
  if (firstSection) assert.ok((label(header)+label(firstSection)).split(phone).length <= 2, path);
  if (hire) {
    const check = nodes.find(n => n.tagName==='a' && label(n)==='Check Availability');
    const group = [...elements(check.parentNode)].filter(n => ['a','button'].includes(n.tagName));
    assert.deepEqual(group.map(label).sort(), ['Check Availability','Text '+phone], path);
  }
}
assert.deepEqual([choices,bars,schemaPhones],[mode==='v2'?10:1,31,39]);
console.log('PASS', mode, '33 routes,',links,'SMS links, 0 call or duplicate actions,',choices,
  'Text/Email selectors,',bars,'two-button bars,',schemaPhones,'JSON-LD telephone fields');
