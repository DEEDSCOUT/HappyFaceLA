// No external services or modifications to the checkout under review.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, appendFileSync, writeFileSync, rmSync, mkdirSync, realpathSync} from 'node:fs';
import {resolve, dirname, basename} from 'node:path';
import {scanOutcomeMeasurementSecurity} from '../../scripts/scan-outcome-measurement-slice1-security.mjs';

const original = resolve(import.meta.dirname,'../..');
const contact = 'tests/api/text-actions.mjs';
const assetCounts = new Map([['scripts/intake-assets.json',1],['tests/api/asset-continuity.mjs',1]]);
const bridge = 'scripts/retained-bridge.mjs';
const mobile = 'tests/api/v2-mobile-layout.py';
const receiptTest='tests/api/intake-v2.mjs';
const widgetTest='tests/api/turnstile-boundary.mjs';
const retired = 'src/pages/soccer-fan-face-painting-los-angeles.astro';
const secret = ['sk','live','SYNTHETICCHECKONLY'].join('_');

test('classified lines remain visible and extra sources cannot borrow trust',()=>{
  const result=scanOutcomeMeasurementSecurity({additionalSources:{[contact]:readFileSync(resolve(original,contact),'utf8')}});
  assert.equal(result.ok,false);
  assert.ok(result.deleted_inputs.includes(retired));
  assert.ok(result.reviewed_findings.some(hit=>hit.file===contact));
  for (const [file, count] of assetCounts) {
    assert.equal(result.raw_findings.filter(hit=>hit.file===file).length,count);
    assert.equal(result.reviewed_findings.filter(hit=>hit.file===file && hit.reason.includes('checksum')).length,count);
  }
  assert.equal(result.reviewed_findings.filter(hit=>hit.file===mobile && hit.reason==='public SMS contact').length,4);
  // The same newly pinned inventory contains one numeric run on each verifier line.
  assert.equal(result.raw_findings.filter(hit=>hit.file===bridge).length,1);
  assert.equal(result.reviewed_findings.filter(hit=>hit.file===bridge && hit.reason==='verified release inventory checksum').length,1);
  for(const file of [bridge,'tests/api/asset-continuity.mjs']){
    const raw=result.raw_findings.filter(hit=>hit.file===file);
    assert.equal(raw.length,1);
    assert.equal(raw[0].rule,'non_fixture_phone_literal');
  }
  assert.ok(result.findings.some(hit=>hit.file===contact && hit.rule==='non_fixture_phone_literal'));
  assert.equal(result.reviewed_findings.filter(hit=>hit.file===widgetTest && hit.reason==='CSP expectation test').length,2);
  assert.equal(result.reviewed_findings.filter(hit=>hit.file===receiptTest && hit.reason==='literal redaction fixture').length,1);
  assert.equal(result.raw_findings.length,result.prohibited_findings+result.reviewed_findings.length);
  assert.ok(result.reviewed_findings.every(hit=>hit.reason && hit.file && hit.line>0));
});

test('edited contents, reused paths, renamed copies and appended secrets fail closed',t=>{
  const workspace=resolve(original,'.astro');
  mkdirSync(workspace,{recursive:true});
  assert.equal(realpathSync(workspace),workspace);
  const root=mkdtempSync(resolve(workspace,'check-scan-'));
  t.after(()=>{
    assert.equal(dirname(realpathSync(root)),workspace);
    assert.match(basename(root),/^check-scan-[a-z0-9]+$/i);
    rmSync(root,{recursive:true,force:true});
  });
  execFileSync('git',['clone','--quiet','--local','--shared','--config','core.autocrlf=false','--config','core.longpaths=true',original,root]);
  const copy='duplicate-public-fixture.txt';
  const data=readFileSync(resolve(root,contact),'utf8');
  writeFileSync(resolve(root,copy),data);
  appendFileSync(resolve(root,contact),'\n// One extra line, previously reviewed values unchanged.\n');
  writeFileSync(resolve(root,retired),secret);
  const newSource='src/measurement/consent.js';
  appendFileSync(resolve(root,newSource),'\n++'+secret+'\n');
  for(const file of [...assetCounts.keys(),mobile]) appendFileSync(resolve(root,file),'\n');
  // An exact reviewed checksum stays suspicious on an unapproved line or path.
  const manifest=JSON.parse(readFileSync(resolve(root,'scripts/intake-assets.json'),'utf8'));
  const reviewed=Object.values(manifest.moves).filter(asset=>/\d{10}/.test(asset.sha256));
  assert.equal(reviewed.length,1);
  for(const file of [bridge,'tests/api/asset-continuity.mjs'])
    appendFileSync(resolve(root,file),'\n// '+reviewed[0].sha256+'\n');
  appendFileSync(resolve(root,widgetTest),'\n');
  appendFileSync(resolve(root,receiptTest),'\n');
  const report=scanOutcomeMeasurementSecurity({root});
  assert.equal(report.findings.filter(h=>h.file===widgetTest && h.rule==='unauthorized_analytics_addition').length,2);
  assert.ok(!report.reviewed_findings.some(h=>h.file===widgetTest));
  assert.equal(report.findings.filter(h=>h.file===receiptTest && h.rule==='non_synthetic_click_id_literal').length,1);
  assert.ok(!report.reviewed_findings.some(h=>h.file===receiptTest));
  assert.equal(report.ok,false);
  for(const file of [contact,copy,bridge,mobile,...assetCounts.keys()]) {
    assert.ok(report.findings.some(h=>h.file===file && h.rule==='non_fixture_phone_literal'));
    assert.ok(!report.reviewed_findings.some(h=>h.file===file));
  }
  for (const file of [newSource,retired])
    assert.ok(report.findings.some(h=>h.file===file && h.rule==='stripe_live_secret'));
  assert.ok(!JSON.stringify(report).includes(secret));
});
