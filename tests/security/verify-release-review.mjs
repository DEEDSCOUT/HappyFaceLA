import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { releaseEnvironment } from '../../scripts/release-assets.mjs';
import { probeContact, verifyContact } from '../../scripts/verify-contact-monitors.mjs';

test('the review branch selects V2 on its own, with an inert measurement program and a working Contact form', async () => {
  const branch = 'event-platform/release-candidate-1230';
  assert.equal(process.env.CF_PAGES, '1');
  assert.equal(process.env.CF_PAGES_BRANCH, branch);
  assert.equal(process.env.PUBLIC_TURNSTILE_SITE_KEY, 'test-qualification');
  assert.deepEqual(Object.keys(process.env).filter(key => key.startsWith('HFLA_')), []);
  const selected = releaseEnvironment(process.env);
  assert.equal(selected.HFLA_INTAKE_V2_ENABLED, 'true');
  const manifest = JSON.parse(readFileSync('dist/build-manifest.json', 'utf8'));
  assert.equal(manifest.gitBranch, branch);
  assert.equal(manifest.gitCommit, execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());
  for (const page of ['contact', 'plan-my-party']) {
    const html = readFileSync('dist/' + page + '/index.html', 'utf8');
    assert.match(html, /<form\b[^>]*\sdata-intake-v2\b/);
    assert.match(html, /data-sitekey="test-qualification"/);
    assert.deepEqual([...html.matchAll(/data-cpf-mode="([^"]+)"/g)].map(match => match[1]), ['off']);
    assert.doesNotMatch(html, /data-demo/);
    if (page === 'contact') {
      assert.ok(html.includes('data-calendar-toggle'));
      await verifyContact(html, selected);
      assert.deepEqual(await probeContact(html), { worker: true, appsScript: true });
      assert.deepEqual(await probeContact(html.replace('action="/api/lead"', 'action="/api/broken"')),
        { worker: false, appsScript: false });
    }
  }
});
