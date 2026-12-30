// Local-only regression fixture. No checkout of the historical build, remote
// fetch, live binding, recorded payload, production token or browser state.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest as quote } from '../../functions/api/quote-request.ts';
import { onRequest as lead } from '../../functions/api/lead.ts';
import { onRequest as claim } from '../../functions/api/conversion-handoff.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const previous = 'e677864b0fbe10904778dcce5ed0bfd74f5b031a';
const origin = 'https://happyfacesla.com';
const destination = 'https://fixture.invalid/delivery';
const current = { quote, lead, claim };
const routes = { quote: '/api/quote-request', lead: '/api/lead', claim: '/api/conversion-handoff' };
export const kinds = ['quote', 'lead'];
export const ordinary = () => 'qrq_' + randomUUID();
export function separate() {
  const k = ordinary();
  const next = k.slice(0, 18) + '8' + k.slice(19, 23) + '8' + k.slice(24);
  assert(/^qrq_[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/.test(next));
  return next;
}

async function historicalHandlers() {
  const git = (args, input) => execFileSync('git', ['--no-lazy-fetch', '--no-optional-locks', ...args],
    { cwd: root, windowsHide: true, input, maxBuffer: 12 * 1024 * 1024 });
  const entry = Object.values(routes).map(path => 'functions' + path + '.ts');
  const names = git(['ls-tree', '-r', '--name-only', previous, '--', ...entry, 'src/lib', 'src/data', 'src/config'])
    .toString().trim().split('\n').filter(s => /\.(ts|js|json)$/.test(s) && !s.includes('/.'));
  const packed = git(['cat-file', '--batch'], names.map(p => previous + ':' + p + '\n').join(''));
  const files = new Map();
  let at = 0;
  for (const name of names) {
    const eol = packed.indexOf(10, at);
    const size = Number(packed.subarray(at, eol).toString().split(' blob ')[1]);
    assert(Number.isSafeInteger(size));
    files.set(name, packed.subarray(eol + 1, eol + 1 + size).toString());
    at = eol + size + 2;
  }
  assert.equal(at, packed.length);
  const result = await build({
    format: 'esm', bundle: true, write: false, logLevel: 'silent',
    stdin: { contents: Object.keys(routes).map((key, i) =>
      "export {onRequest as " + key + "} from './" + entry[i] + "';").join('\n') },
    plugins: [{ name: 'pinned-local-handlers', setup(builder) {
      builder.onResolve({ filter: /.*/ }, args => {
        assert(args.path.startsWith('.'), 'Only pinned relative imports are allowed');
        const path = posix.normalize(posix.join(posix.dirname(args.importer), args.path));
        const local = [path, path + '.ts', path + '.json'].find(candidate => files.has(candidate));
        assert(local, 'Missing local historical dependency');
        return { path: local, namespace: 'git' };
      });
      builder.onLoad({ filter: /.*/, namespace: 'git' }, ({ path }) =>
        ({ contents: files.get(path), loader: path.endsWith('.json') ? 'json' : 'ts' }));
    } }],
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}
const legacy = await historicalHandlers();
const ddl = name => readFileSync(new URL('../../migrations/d1/' + name + '.sql', import.meta.url), 'utf8');

export function granted() {
  const touch = { at: Date.now() - 300, params: { gclid: 'TEST-Current', utm_source: 'google', utm_medium: 'cpc' } };
  return { wave4: { consent: { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted',
    ad_personalization: 'denied' }, first: touch, latest: touch } };
}

function body(kind, key, changes, native) {
  return {
    intakeVersion: '2', inquiryType: 'quote', source_page: kind === 'quote' ? '/plan-my-party/' : '/contact/',
    ...(!native ? kind === 'quote' ? { quotePolicy: 'capacity-v2.1', coverageChoices: ['recommended', 'limited'] }
      : { coverageChoice: 'recommended' } : {}),
    firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test', phone: '',
    preferredContactMethod: 'email', consent: true, specialRequests: 'Local test only', honeypot: '',
    eventType: 'birthday-party', eventDate: '2099-03-16', startTime: '15:00', endTime: '16:30',
    timeUnsure: false, locationMode: 'zip_only', city: 'TestCity', street: '', state: '', zip: '90001', venueName: '',
    children: 24, countMode: 'exact', allServices: 'yes', staffingModel: 'multi_skill',
    services: ['face-painting'], gallerySlugs: [], quoteRequestIdempotencyKey: key, ...changes,
    'cf-turnstile-response': randomUUID(),
  };
}

export function fixture(t, kind) {
  const db = createDb(), side = createDb();
  // createDb already includes 0005's columns via 0007. Add the original
  // indexes and offline outbox so unexpected writes show up in snapshots.
  const extension = ddl('0005_closed_loop_ads_attribution_outbox');
  const indexes = extension.indexOf('CREATE INDEX idx_quote_requests_gclid');
  assert(indexes > 0);
  db.sql.exec(extension.slice(indexes));
  for (const name of ['0001_d1_availability_source', '0008_quote_projection_key', '0009_web_conversion_handoffs',
    '0010_payment_receipts', '0011_intake_capacity_v2', '0012_intake_quote_options']) db.sql.exec(ddl(name));
  side.sql.exec(ddl('0006_outcome_measurement_sidecar'));
  const env = {
    TURNSTILE_SECRET_KEY: randomUUID(), TURNSTILE_HOSTNAME: new URL(origin).hostname,
    HFLA_INTAKE_V2_ENABLED: 'true', PHASE2A_DISPATCH_ENABLED: 'true', QUOTE_REQUEST_MAKE_WEBHOOK_URL: destination,
    WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1', WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true',
    OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true', OUTCOME_MEASUREMENT_D1: side,
  };
  const pending = new Set(), delivered = [], logs = [], privateValues = new Set([env.TURNSTILE_SECRET_KEY]);
  let blocked = 0;
  for (const method of ['info', 'warn', 'error']) t.mock.method(console, method, (...args) => logs.push(args));
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify' && init.method === 'POST' &&
        init.body.get('secret') === env.TURNSTILE_SECRET_KEY && pending.delete(init.body.get('response'))) {
      return Response.json({ success: true, hostname: env.TURNSTILE_HOSTNAME, action: 'intake_v2' });
    }
    if (url === destination && init.method === 'POST') {
      delivered.push(JSON.parse(init.body).website_lead_id);
      return new Response(null, { status: 202 });
    }
    blocked++;
    throw Error('No outbound traffic');
  });
  const rows = (table, conn = db) => conn.sql.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all();
  t.after(() => {
    try {
      assert.equal(blocked + pending.size, 0);
      const text = JSON.stringify([rows('slot_audit_log'), logs]);
      for (const item of privateValues) if (item) assert(!text.includes(item), 'Private value in audit or logs');
    } finally { db.sql.close(); side.sql.close(); }
  });
  const snapshot = () => JSON.stringify([
    ...['website_intake', 'website_intake_effects', 'website_intake_evidence', 'quote_requests',
      'website_intake_capacity', 'web_conversion_handoffs_v1', 'stripe_payment_ledger_v1', 'stripe_writeback_outbox_v1',
      'google_ads_offline_conversion_outbox', 'slot_holds', 'booking_slot_links'].map(table => rows(table)),
    rows('lead_attribution_v1', side), rows('lead_attribution_insert_audit_v1', side), delivered,
  ]);
  function state(n) {
    const receipts = rows('website_intake');
    assert.equal(receipts.length, n, 'Unexpected receipt count');
    assert.equal(delivered.length, n, 'Unexpected attempted send count');
    assert.equal(rows('website_intake_effects').length, n * 3);
    assert.equal(rows('quote_requests').length, kind === 'quote' ? n : 0);
    assert.equal(rows('website_intake_capacity').length, n);
    for (const receipt of receipts) {
      const id = receipt.website_lead_id;
      assert.equal(receipt.dispatch_state, 'accepted');
      assert.equal(delivered.filter(value => value === id).length, 1);
      assert.deepEqual(rows('website_intake_effects').filter(r => r.website_lead_id === id)
        .map(r => r.effect).sort(), ['crm', 'owner', 'sheet']);
    }
    assert.equal(db.sql.prepare('PRAGMA foreign_key_check').all().length, 0);
    return snapshot();
  }
  async function post(target, data, { profile = 'protected', native, binding = db, oldMedia } = {}) {
    const old = profile === 'old';
    const type = native ? 'application/x-www-form-urlencoded'
      : old || oldMedia ? 'application/json' : 'application/json; hfla-capture=2';
    const form = new URLSearchParams();
    if (native) for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) for (const item of [value].flat()) form.append(key, String(item));
    }
    const request = new Request(origin + routes[target], { method: 'POST',
      headers: { origin, 'sec-fetch-site': 'same-origin', 'cf-connecting-ip': randomUUID(), 'content-type': type },
      body: native ? form : JSON.stringify(data) });
    const waits = [];
    const handler = (old ? legacy : current)[target];
    const response = await handler({ request, env: { ...env, AVAILABILITY_D1: binding,
      ...(profile === 'protected' ? { HFLA_CAPTURE_CUTOVER: '2' } : {}) }, waitUntil: p => waits.push(p) });
    await Promise.all(waits);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    if (native) {
      assert.match(response.headers.get('content-type'), /^text\/html/);
      return { status: response.status, html: await response.text() };
    }
    const result = await response.json();
    for (const value of [result.lead_id, result.conversion_permit]) if (value) privateValues.add(value);
    return { status: response.status, data: result };
  }
  const send = (key, changes = {}, options = {}) => {
    const data = body(kind, key, changes, options.native);
    const token = data['cf-turnstile-response'];
    pending.add(token);
    for (const value of [key, token, data.email, data.specialRequests, 'TEST-Current', 'TEST-Other']) privateValues.add(value);
    return post(kind, data, options);
  };
  async function consume(original, options) {
    assert(original.data.conversion_permit);
    const result = await post('claim', { lead_id: original.data.lead_id,
      conversion_permit: original.data.conversion_permit }, options);
    assert.equal(result.status, 200);
    return result.data.accepted;
  }
  // Pause after verification, just before the real old INSERT. Nothing rewrites
  // the statement, the return value or the current receiver's transaction.
  async function delayOld(key, changes = {}) {
    let resume, arrived;
    const wait = new Promise(resolve => { resume = resolve; });
    const ready = new Promise(resolve => { arrived = resolve; });
    const binding = { ...db, prepare(query) {
      const statement = db.prepare(query);
      if (!query.startsWith('INSERT INTO website_intake ')) return statement;
      return { bind(...args) {
        const bound = statement.bind(...args);
        return { async first(...columns) {
          arrived();
          await wait;
          return bound.first(...columns);
        } };
      } };
    } };
    const result = send(key, changes, { profile: 'old', binding });
    await Promise.race([ready, result.then(r => assert.fail('Old request terminated before insert, HTTP ' + r.status))]);
    return async () => { resume(); return result; };
  }
  return { db, rows, snapshot, state, send, consume, delayOld };
}

export function saved(reply, duplicate = false) {
  assert.equal(reply.status, 200);
  assert(reply.data.ok && reply.data.received && reply.data.persisted && reply.data.lead_id);
  assert.equal(reply.data.duplicate, duplicate);
  if (duplicate) assert(!reply.data.conversion_permit && !reply.data.conversion_eligible);
}
export function refused(reply, status = 409, review = true) {
  assert.equal(reply.status, status);
  if (review) assert.equal(reply.data.error, 'check_request');
  for (const key of ['ok', 'received', 'persisted', 'conversion_eligible', 'ownerNotificationQueued',
    'ownerNotificationSent', 'sheetWritten', 'crmPosted']) assert.equal(reply.data[key], false, key);
  for (const key of ['leadId', 'lead_id', 'website_lead_id', 'duplicate', 'conversion_permit']) {
    assert.equal(Object.hasOwn(reply.data, key), false, key);
  }
}
