// Run after the selected interface has replaced any intermediate HTML. The
// release controller also compares these three sources with both monitors
// (test-calendar-ready.mjs --site-root). Never copy relay or scheduling code.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { releaseEnvironment } from './release-assets.mjs';
import { stage } from './retained-bridge.mjs';

function pinned(name, expected) {
  const url = new URL('./contact-monitors/' + name, import.meta.url);
  const source = readFileSync(url, 'utf8').replaceAll('\r\n', '\n');
  if (createHash('sha256').update(source).digest('hex') !== expected)
    throw Error('Contact monitor source drift in ' + name);
  return source;
}

const shared = pinned('shared.js', 'e4075aa7e3e2e1a56fe1b9696e9f69aea18fcfe461a2a26c7bdc1ea61a9942a2');
const apps = pinned('apps-script.js', 'fe7a8f19267cc7db440f9b1a0f3d76209a3ff54b1c3a108049b703efa3a2bbeb');
pinned('worker.mjs', '99ef0c6cfdd66ef499fb2d5618634f662712c31f3308261f20ca07057feef620');
const { assertWorkerContact } = await import('./contact-monitors/worker.mjs');
const { htmlResponse, contactReady } = runInNewContext(shared + '\n({ htmlResponse, contactReady })');
const contactResponseReady = runInNewContext(shared + apps + '\ncontactResponseReady_');

// Only the reviewed predicates execute. Supply the page as data in each
// runtime's response shape. A validator exception must fail even a demo test.
export async function probeContact(html, status = 200, type = 'text/html; charset=utf-8') {
  const page = new Response(html, { status, headers: { 'content-type': type } });
  const appsScript = contactResponseReady({
    getHeaders: () => ({ 'Content-Type': type }),
    getResponseCode: () => status,
    getContentText: () => html,
  });
  try {
    await assertWorkerContact(page, htmlResponse, contactReady);
    return { worker: true, appsScript };
  } catch (error) {
    if (error.message !== 'contact unavailable') throw error;
    return { worker: false, appsScript };
  }
}

export async function verifyContact(html, env) {
  const v2 = stage(env) === 2;
  // Only the existing inert local demo and two fixed Pages review builds
  // must be rejected. A marker in the document can never opt out of the gate.
  const inert = v2 && (
    (!env.CF_PAGES && env.HFLA_LOCAL_DEMO === '1') ||
    (env.CF_PAGES === '1' && ['event-platform/phase2c-retained-assets',
      'event-platform/phase2c-time-select'].includes(env.CF_PAGES_BRANCH))
  );
  const { worker, appsScript } = await probeContact(html);
  const expected = !inert;
  if (worker !== expected || appsScript !== expected)
    throw Error('Contact check failed. Worker=' + worker + ' AppsScript=' + appsScript);
  if (v2 !== /<form\b[^>]*\sdata-intake-v2\b/.test(html))
    throw Error('Contact did not use the selected intake version');
  if (v2 && !inert && html.includes('data-calendar-toggle') !== (env.HFLA_QUOTE_UI !== 'previous'))
    throw Error('Contact did not use the selected quote interface');
  return inert ? 'Inert Contact preview rejected by both monitors' : 'Contact passed Worker and Apps Script';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(await verifyContact(readFileSync('dist/contact/index.html', 'utf8'), releaseEnvironment(process.env)));
}
