import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { probeContact, verifyContact } from '../../scripts/verify-contact-monitors.mjs';

const html = readFileSync('dist/contact/index.html', 'utf8');
const previous = process.env.HFLA_QUOTE_UI === 'previous';
const rejected = { worker: false, appsScript: false };
const broken = html.replace('action="/api/lead"', 'action="/api/broken"');

test('the selected keyed V2 page passes both monitors after packaging', async () => {
  assert.equal(process.env.HFLA_INTAKE_V2_ENABLED, 'true');
  assert.equal(process.env.HFLA_CPF_PRODUCTION_GOOGLE, 'approved');
  assert.ok(html.includes('data-cpf-mode="production"'));
  assert.ok(html.includes('data-sitekey="test-qualification"'));
  assert.ok(!html.includes('data-demo'));
  assert.equal(html.includes('data-calendar-toggle'), !previous);
  assert.deepEqual(await probeContact(html), { worker: true, appsScript: true });
  await verifyContact(html, process.env);
});

test('both probes reject non-HTML responses, redirects and server errors', async () => {
  for (const [status, type] of [[200, 'text/plain'], [302, 'text/html'], [500, 'text/html']])
    assert.deepEqual(await probeContact(html, status, type), rejected);
});

test('a valid but stale interface cannot qualify the selected build', async () => {
  const wrong = { ...process.env, HFLA_QUOTE_UI: previous ? undefined : 'previous' };
  await assert.rejects(verifyContact(html, wrong), /selected quote interface/);
  await assert.rejects(verifyContact(html, {}), /selected intake version/);
});

test('neither demo markup nor the local demo flag disables the Pages gate', async () => {
  const demo = html.replace('<form ', '<form data-demo ');
  const local = { HFLA_INTAKE_V2_ENABLED: 'true', HFLA_LOCAL_DEMO: '1' };
  await verifyContact(demo, local);
  await assert.rejects(verifyContact(html, local), /Contact check failed/);
  for (const branch of ['main', 'event-platform/preview']) {
    const pages = { ...local, CF_PAGES: '1', CF_PAGES_BRANCH: branch };
    await assert.rejects(verifyContact(demo, pages), /Contact check failed/);
  }
});

test('a broken action, widget, date, submit or unsupported icon fails both probes', async () => {
  for (const bad of [
    broken, html.replace('data-sitekey=', 'data-missing-key='),
    html.replace('name="eventDate"', 'name="missingDate"'),
    html.replace('data-send', 'disabled data-send'),
    html.replace('<form ', '<form data-demo '),
    html.replace('</form>', '<svg></svg></form>'),
  ]) {
    assert.ok(bad !== html, 'mutation did not alter the built Contact page');
    assert.deepEqual(await probeContact(bad), rejected);
  }
});

test('the actual release command refuses a broken Contact page in an isolated dist', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'contact-gate-'));
  try {
    const page = join(cwd, 'dist/contact/index.html');
    mkdirSync(join(cwd, 'dist/contact'), { recursive: true });
    const script = fileURLToPath(new URL('../../scripts/verify-contact-monitors.mjs', import.meta.url));
    const run = body => {
      writeFileSync(page, body);
      return spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
    };
    assert.equal(run(html).status, 0);
    const failure = run(broken);
    assert.equal(failure.status, 1);
    assert.match(failure.stderr, /Contact check failed\. Worker=false AppsScript=false/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
