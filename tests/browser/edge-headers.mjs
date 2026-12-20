// After npm run build. Independently check executable text in the final HTML.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('the compiled review feed skips only preview builds on project subdomains', () => {
  for (const file of ['index.html', 'reviews/index.html']) {
    const html = readFileSync(join('dist', file), 'utf8');
    const modules = [...html.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)]
      .map(match => match[1]).filter(source => source.includes('/api/google-reviews'));
    assert.equal(modules.length, 1);
    for (const preview of [true, false]) {
      for (const [hostname, alias] of [
        ['happyfacesla.com', false], ['www.happyfacesla.com', false],
        ['happyfacesla.pages.dev', false], ['otherhappyfacesla.pages.dev', false],
        ['preview.happyfacesla.pages.dev.invalid', false],
        ['event-platform-phase2b-upgra.happyfacesla.pages.dev', true],
        ['123abcd.happyfacesla.pages.dev', true],
      ]) {
        const requests = [];
        const dataset = preview ? { previewReviewsDisabled: 'true' } : {};
        runInNewContext(modules[0], {
          document: { readyState: 'complete', querySelector: () => ({ dataset }) },
          location: { hostname },
          fetch: async path => { requests.push(path); return { ok: false }; },
        }, { timeout: 1000 });
        assert.deepEqual(requests, preview && alias ? [] : ['/api/google-reviews'], hostname);
      }
    }
  }
});

test('compiled policy covers every inline script and all ten intake forms', () => {
  const headers = readFileSync('dist/_headers', 'utf8').replaceAll('\r', '');
  const enforcedPolicies = [...headers.matchAll(/^  Content-Security-Policy: (.+)$/gim)];
  const proposedPolicies = [...headers.matchAll(/^  Content-Security-Policy-Report-Only: (.+)$/gim)];
  assert.equal(enforcedPolicies.length, 1);
  assert.equal(proposedPolicies.length, process.env.HFLA_CSP_STAGE === 'enforce' ? 0 : 1);
  const enforced = enforcedPolicies[0][1];
  const proposed = proposedPolicies[0]?.[1];
  const policy = proposed ?? enforced;
  assert.match(enforced, /frame-ancestors 'none'/);
  assert.match(enforced, /form-action 'self'/);
  assert.match(enforced, /upgrade-insecure-requests/);
  if (proposed) {
    assert.doesNotMatch(enforced, /script-src|connect-src|default-src/);
    assert.match(proposed, /; report-to hfla-observer$/);
    assert.doesNotMatch(proposed, /upgrade-insecure-requests/);
  }
  assert.doesNotMatch(headers, /Reporting-Endpoints:|report-uri /i);
  if (process.env.CF_PAGES_COMMIT_SHA) assert(headers.includes('X-HFLA-Revision: ' + process.env.CF_PAGES_COMMIT_SHA));
  const scripts = policy.match(/(?:^|; )script-src ([^;]+)/)[1];
  const connections = policy.match(/(?:^|; )connect-src ([^;]+)/)[1].split(' ');
  assert(scripts.split(' ').includes('https://static.cloudflareinsights.com'));
  assert(!scripts.split(' ').includes('https://cloudflareinsights.com'));
  assert(connections.includes('https://cloudflareinsights.com'));
  const isDoubleClick = source => /doubleclick\.net/i.test(source);
  assert.deepEqual(scripts.split(' ').filter(isDoubleClick), [
    'https://googleads.g.doubleclick.net/pagead/viewthroughconversion/',
  ]);
  assert.deepEqual(connections.filter(isDoubleClick).sort(), [
    'https://ad.doubleclick.net/ccm/',
    'https://stats.g.doubleclick.net',
  ]);
  // Catch extra permissions in any other directive or header.
  assert.equal(headers.match(/doubleclick\.net/gi)?.length, 3);
  assert.deepEqual(connections.filter(source => source.includes('*')).sort(), [
    'https://*.analytics.google.com', 'https://*.clarity.ms',
    'https://*.google-analytics.com', 'https://*.google.com',
  ]);
  assert.doesNotMatch(policy, /(?:^|\s)https?:(?:\s|;|$)/i);
  assert(!connections.includes('https://static.cloudflareinsights.com'));
  assert(!policy.includes('*.cloudflareinsights.com'));
  assert.doesNotMatch(scripts, /unsafe-|\*|data:|blob:/);
  assert.match(scripts, /https:\/\/challenges.cloudflare.com/);
  assert.match(policy, /frame-src https:\/\/challenges.cloudflare.com/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.match(policy, /form-action 'self'/);
  assert.match(headers, /Strict-Transport-Security: max-age=300\n/);
  assert.match(headers, /Cache-Control: public, max-age=0, must-revalidate\n/);
  assert.match(headers, /\/_astro\/\*\n  ! Cache-Control\n  Cache-Control: public, max-age=31536000, immutable/);
  assert(headers.split('\n').every(line => line.length <= 2000));
  const hashes = new Set();
  let pages = 0, forms = 0;
  for (const file of readdirSync('dist', { recursive: true }).filter(path => path.endsWith('.html'))) {
    const html = readFileSync(join('dist', file), 'utf8').replace(/\r\n?/g, '\n');
    for (const [, attrs, code] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc=|application\/ld\+json/i.test(attrs)) continue;
      hashes.add("'sha256-" + createHash('sha256').update(code).digest('base64') + "'");
    }
    const intake = [...html.matchAll(/<form\b[^>]*action="\/api\/(?:lead|quote-request)"[^>]*>.*?<\/form>/gs)];
    if (intake.length) pages++;
    for (const [form] of intake) {
      assert.match(form, /method="post"/);
      assert.match(form, /data-turnstile-widget/);
      assert.match(form, /data-turnstile-status/);
      assert.match(form, /<noscript>/);
      forms++;
    }
  }
  assert.deepEqual([pages, forms], [9, 10]);
  const expected = new Set([...hashes,
    "'sha256-JRcwBp8uzAFxsm7h/rQlcZbez/mD5PlIKffLGSgnJko='",
    "'sha256-J8Mk0Y0gvdLTzoBxBJio/u9T813qxZc8vhqUoxpwOBk='",
  ]);
  assert.equal(expected.size, hashes.size + 2);
  assert.deepEqual(new Set(scripts.split(' ').filter(word => word.startsWith("'sha256-"))), expected);
});
