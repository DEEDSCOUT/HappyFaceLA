import { createHash } from 'node:crypto';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'parse5';

// Use the browser's parsed text, including normalized newlines. Hashing source
// templates would miss Astro's inline modules and build-time transformations.
const hashes = new Set();
const production = process.env.CF_PAGES === '1' && process.env.CF_PAGES_BRANCH === 'main';

function visit(node) {
  const attrs = Object.fromEntries((node.attrs || []).map(({ name, value }) => [name, value]));
  if (node.tagName === 'script' && !('src' in attrs) && attrs.type !== 'application/ld+json') {
    const code = node.childNodes.map(child => child.value).join('');
    hashes.add("'sha256-" + createHash('sha256').update(code).digest('base64') + "'");
  }
  if (Object.keys(attrs).some(key => /^on[a-z]+$/.test(key))) {
    throw new Error('Inline event handler would violate CSP');
  }
  if (production && 'data-turnstile' in attrs &&
      (!/^[\w-]{20,64}$/.test(attrs['data-sitekey'] || '') || /^[123]x0+/.test(attrs['data-sitekey']))) {
    throw new Error('Production requires a real PUBLIC_TURNSTILE_SITE_KEY');
  }
  for (const child of node.childNodes || []) visit(child);
}

const pages = (await readdir('dist', { recursive: true })).filter(path => path.endsWith('.html'));
for (const path of pages) visit(parse(await readFile(join('dist', path), 'utf8')));
const template = await readFile('public/_headers', 'utf8');
const marker = "script-src 'self'";
if (!hashes.size || !template.includes(marker)) throw new Error('Missing CSP script hashes or template');
// Two fixed Google Tag Gateway scripts added after the Pages build. Recheck
// these pins against the zone configuration and every route before promotion.
// Never derive trusted script bytes by fetching arbitrary HTML during a build.
const gateway = [
  "'sha256-JRcwBp8uzAFxsm7h/rQlcZbez/mD5PlIKffLGSgnJko='", // first-party bootstrap
  "'sha256-J8Mk0Y0gvdLTzoBxBJio/u9T813qxZc8vhqUoxpwOBk='", // data layer initialization
];
const sources = [...new Set([...hashes, ...gateway])].sort();
// Never weaken navigation or embedding protections while measuring scripts.
// The release browser listens for securitypolicyviolation. No remote report
// collector is registered, so visitor URLs and referrers stay on the device.
const stage = process.env.HFLA_CSP_STAGE ?? 'report-only';
if (!['report-only', 'enforce'].includes(stage)) throw new Error('Invalid CSP stage');
const revision = process.env.CF_PAGES_COMMIT_SHA;
if (revision && !/^[0-9a-f]{40}$/.test(revision)) throw new Error('Invalid revision');
const base = "base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; upgrade-insecure-requests";
const compiled = template.replace(marker, marker + ' ' + sources.join(' '));
const policy = compiled.match(/^  Content-Security-Policy: (.+)$/m)?.[1];
if (!policy || !policy.endsWith('; upgrade-insecure-requests')) throw new Error('Unexpected policy template');
const scriptPolicy = policy.replace(/; upgrade-insecure-requests$/, '');
const staged = stage === 'enforce' ? policy :
  base + '\n  Content-Security-Policy-Report-Only: ' + scriptPolicy + '; report-to hfla-observer';
const headers = compiled.replace(policy, () => staged + (revision ? '\n  X-HFLA-Revision: ' + revision : ''));
const lines = headers.split(/\r?\n/);
if (lines.some(line => line.length > 2000) || lines.filter(line => line.startsWith('/')).length > 100) {
  throw new Error('Pages _headers limit exceeded');
}
await writeFile('dist/_headers', headers);
console.log('Pages headers:', stage, pages.length, 'documents,', hashes.size, 'compiled script hashes,', gateway.length, 'gateway pins');
