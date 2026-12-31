import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { policyForHtml } from '../../scripts/compile-csp.mjs';

import { retiredPath } from '../../scripts/owner-baseline/campaign-retirement.mjs';

test('every emitted document, 404 alias and private manifest has its exact release headers', () => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const read = file => readFileSync(join('dist', file), 'utf8');
  assert.equal(JSON.parse(read('build-manifest.json')).gitCommit, head);
  const pre = process.env.HFLA_PRE_CARRIER === '1';
  const frozen = JSON.parse(readFileSync('scripts/retained-assets.json', 'utf8'));
  const files = Object.keys(frozen.legacyHTML).filter(file => pre || '/' + file !== retiredPath + '/index.html').sort();
  assert.equal(files.length, pre ? 33 : 32);
  const actual = readdirSync('dist', { recursive: true }).filter(file => file.endsWith('.html'));
  assert.deepEqual(actual.map(file => file.replaceAll('\\', '/')).sort(), files);
  const expected = [
    '/release-manifest.json', '  Cache-Control: no-store', '  CDN-Cache-Control: no-store',
    '  X-Robots-Tag: noindex, nofollow', '',
    '/build-manifest.json', '  Cache-Control: no-store', '  CDN-Cache-Control: no-store',
    '# Generated route policies (compile-csp.mjs)',
  ];
  for (const file of files) {
    const route = '/' + file.replace(/(^|\/)index\.html$/, '$1');
    const policy = '  Content-Security-Policy: ' + policyForHtml(read(file));
    const revision = '  X-HFLA-Release: ' + head;
    expected.push(route, policy, revision);
    if (file === '404.html') expected.push('/404', policy, revision);
  }
  assert.deepEqual(read('_headers').split(/\r?\n/), [...expected, '']);
});
