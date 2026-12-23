// One synthetic browser case per private pipe. Only the in-process Request
// presented to the Pages code uses the approved origin. All I/O is loopback.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare, Response as LocalResponse } from 'miniflare';
import { seedIntakeSchema } from './fixture-intake-schema.mjs';
import { syntheticGrant } from '../wave4-server-fixtures.mjs';

const origin = 'https://happyfacesla.com';
const check = '/api/booking-eligibility', quote = '/api/quote-request', claim = '/api/conversion-handoff';
const planner = '/plan-my-party/';
const fields = ['gclid', 'gbraid', 'wbraid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];
const digest = value => createHash('sha256').update(value).digest('hex');

// Apply only the intake fixture migrations to two empty, disposable local databases.
async function migrate(db, file, transform = sql => sql) {
  const statements = [];
  let sql = '';
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  for (const raw of transform(source).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('--')) continue;
    sql += line + '\n';
    if (sql.startsWith('CREATE TRIGGER') ? line !== 'END;' : !line.endsWith(';')) continue;
    statements.push(db.prepare(sql));
    sql = '';
  }
  assert.equal(sql, '');
  const results = await db.batch(statements);
  assert.equal(results.length, statements.length);
  assert(results.every(row => row.success));
}

async function bundleHandlers() {
  const bundle = await build({
    format: 'esm', bundle: true, write: false, logLevel: 'silent',
    stdin: { resolveDir: import.meta.dirname, contents: `
      import {onRequestPost as check} from '../../functions/api/booking-eligibility.ts';
      import {onRequest as quote} from '../../functions/api/quote-request.ts';
      import {onRequest as claim} from '../../functions/api/conversion-handoff.ts';
      const routes = {'${check}': check, '${quote}': quote, '${claim}': claim};
      export default {async fetch(input, env) {
        const {hostname, pathname, search} = new URL(input.url);
        if (hostname !== '127.0.0.1' || input.method !== 'POST' || search || !routes[pathname])
          return new Response(null, {status:403});
        const request = new Request('${origin}' + pathname, input);
        const pending = [];
        const response = await routes[pathname]({request, env, waitUntil: p => pending.push(p)});
        // Finish attribution before the harness queries the local sidecar.
        await Promise.all(pending);
        return response;
      }};
    ` },
  });
  return bundle.outputFiles[0].text;
}

async function verifyReceipt(db, sidecar, body, reply) {
  const { consent, first, latest } = body.wave4;
  const ads = consent.ad_storage === 'granted' && consent.ad_user_data === 'granted';
  const analytics = consent.analytics_storage === 'granted';
  const granted = ads && analytics;
  assert(reply.received && reply.persisted && reply.duplicate === false);
  assert.equal(reply.conversion_eligible, granted);
  assert.equal(Object.hasOwn(reply, 'conversion_permit'), granted);
  for (const flag of ['notification_ack', 'sheet_ack', 'crm_ack', 'delivery_verified']) assert.equal(reply[flag], false);
  const row = await db.prepare(`SELECT i.website_lead_id, i.route, i.source_page AS page, i.canonical_payload_json,
    q.source_page, q.service_window_minutes AS minutes, q.required_artist_count AS artists, q.duration_minutes AS duration,
    q.computed_end_time AS end, q.duration_source AS source, q.kids_count_actual AS children,
    q.manual_review_reasons_json AS reasons, q.quote_outcome AS classification,
    ${fields.flatMap(k => ['q.' + k, 'q.first_' + k, 'q.submit_' + k]).join(',')}
    FROM website_intake i JOIN quote_requests q ON q.lead_id = i.website_lead_id
    WHERE i.key_kind = 'client' AND i.canonical_payload_json = q.canonical_payload_json`).first();
  assert.equal(row.route, quote);
  const saved = JSON.parse(row.canonical_payload_json);
  for (const path of [row.page, row.source_page, saved.sourcePage]) assert.equal(path, planner);
  for (const id of [row.website_lead_id, saved.leadId, reply.leadId, reply.website_lead_id]) assert.equal(id, reply.lead_id);
  assert.equal(saved.systemEstimatedTotalCents, null);
  assert.equal(saved.systemRetainerCents, null);
  assert.deepEqual(saved.wave4, body.wave4);
  assert.deepEqual(saved.manualReviewReasons, JSON.parse(row.reasons));
  const capture = (await sidecar.prepare(`SELECT source_lead_id, source_system, source_page, capture_state,
    ${fields.join(',')} FROM lead_attribution_v1`).all()).results;
  assert.equal(capture.length, Number(ads || analytics));
  assert.equal(await sidecar.prepare(`SELECT count(*) AS n FROM lead_attribution_insert_audit_v1
    JOIN lead_attribution_v1 USING (source_lead_id,source_system,record_sha256,capture_state)`).first('n'), capture.length);
  if (capture.length) {
    assert.equal(capture[0].source_lead_id, reply.lead_id);
    assert.equal(capture[0].source_system, 'HFLA_PLAN_MY_PARTY');
    assert.equal(capture[0].source_page, planner);
    assert.equal(capture[0].capture_state, 'CAPTURED');
  }
  for (const key of fields) {
    const value = latest?.params[key] ?? null;
    assert.equal(row[key], value);
    assert.equal(row['submit_' + key], value);
    assert.equal(row['first_' + key], first?.params[key] ?? null);
    assert.equal(capture[0]?.[key] ?? null, value);
  }
  return {
    attribution: fields.filter(key => row[key] !== null).sort(),
    minutes: row.minutes, artists: row.artists, end: row.end, duration: row.duration,
    source: row.source, children: row.children, classification: row.classification,
    reasons: saved.manualReviewReasons, recommended: saved.recommendedDurationMinutes,
  };
}

async function runCase(script, exercise) {
  let egress = 0;
  const worker = new Miniflare({
    script, modules: true, host: '127.0.0.1', port: 0, cf: false, compatibilityDate: '2024-09-23',
    d1Persist: 'memory:', d1Databases: ['AVAILABILITY_D1', 'OUTCOME_MEASUREMENT_D1'],
    log: new Log(LogLevel.NONE),
    handleRuntimeStdio(stdout, stderr) { stdout.resume(); stderr.resume(); },
    bindings: {
      PHASE2A_DISPATCH_ENABLED: 'false', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
      WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
    },
    outboundService() { egress++; return new LocalResponse(null, { status: 403 }); },
  });
  try {
    const db = await worker.getD1Database('AVAILABILITY_D1');
    const sidecar = await worker.getD1Database('OUTCOME_MEASUREMENT_D1');
    await seedIntakeSchema({ db, sidecar, migrate,
      intake: '../migrations/d1/0007_phase2a_intake.sql', projection: '../migrations/d1/0008_quote_projection_key.sql' });
    await migrate(db, '../migrations/d1/0009_web_conversion_handoffs.sql');
    const ledger = () => db.prepare(`SELECT immutable_lead_id, conversion_stage, issued_at, permit_sha256, accepted_at
      FROM web_conversion_handoffs_v1`).first();
    let receipt, details = { attribution: [] }, replayRejected = false;
    await exercise(async ({ path, headers, body, blocked }) => {
      assert.equal(blocked, false);
      assert([check, quote, claim].includes(path));
      assert(Object.keys(headers).every(k => ['origin', 'content-type', 'sec-fetch-site', 'referer'].includes(k)));
      if (path !== check) assert.equal(headers.origin, origin);
      const post = async () => {
        const result = await worker.dispatchFetch('http://127.0.0.1' + path,
          { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' });
        assert.equal(result.status, 200);
        assert.equal(result.headers.get('cache-control'), 'no-store');
        const reply = await result.json();
        assert.equal(reply.ok, true);
        return reply;
      };
      const reply = await post();
      if (path === quote) {
        assert(!receipt);
        receipt = reply;
        details = await verifyReceipt(db, sidecar, body, reply);
        if (reply.conversion_eligible) {
          const pending = await ledger();
          assert.equal(pending.immutable_lead_id, reply.lead_id);
          assert.equal(pending.conversion_stage, 'web-lead-received');
          assert.equal(pending.permit_sha256, digest(reply.conversion_permit));
          assert.equal(pending.accepted_at, null);
        }
      }
      if (path === claim) {
        assert(!replayRejected && receipt?.conversion_eligible);
        assert.deepEqual(body, { lead_id: receipt.lead_id, conversion_permit: receipt.conversion_permit });
        assert.equal(reply.accepted, true);
        assert.equal(reply.lead_id, receipt.lead_id);
        assert.equal(reply.conversion_stage, 'web-lead-received');
        const accepted = await ledger();
        assert.equal(accepted.immutable_lead_id, receipt.lead_id);
        assert.equal(accepted.permit_sha256, null);
        assert(accepted.accepted_at >= accepted.issued_at && accepted.accepted_at < accepted.issued_at + 300);
        // This is an independent server replay. Only the initial reply reaches the browser.
        assert.deepEqual(await post(), { ok: true, accepted: false });
        assert.deepEqual(await ledger(), accepted);
        replayRejected = true;
      }
      const counts = await db.prepare(`SELECT
        (SELECT count(*) FROM website_intake) receipts, (SELECT count(*) FROM quote_requests) quotes,
        (SELECT count(*) FROM web_conversion_handoffs_v1) issued,
        (SELECT count(*) FROM web_conversion_handoffs_v1 WHERE accepted_at IS NOT NULL AND permit_sha256 IS NULL) accepted,
        (SELECT count(*) FROM website_intake WHERE dispatch_state <> 'disabled') dispatched,
        (SELECT count(*) FROM website_intake_effects WHERE state = 'pending') pending,
        (SELECT count(*) FROM google_ads_offline_conversion_outbox) queued,
        (SELECT count(*) FROM slot_holds) holds`).first();
      assert.deepEqual(counts, { receipts: Number(!!receipt), quotes: Number(!!receipt),
        issued: Number(!!receipt?.conversion_eligible), accepted: Number(replayRejected),
        dispatched: 0, pending: receipt ? 3 : 0, queued: 0, holds: 0 });
      assert.equal(egress, 0);
      return { reply, audit: { ...counts, ...details, replayRejected, egress } };
    });
  } finally {
    await worker.dispose();
    assert.equal(egress, 0);
  }
}

async function selfTest(script) {
  for (const key of ['gclid', 'gbraid', 'wbraid', null]) {
    await runCase(script, async send => {
      const headers = { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
      const post = (path, body) => send({ path, body, headers, blocked: false });
      await post(check, { eventType: 'birthday-party', services: ['face-painting'], kidsCountBucket: '1-10',
        kidsCountActual: 8, durationMinutes: 90, travelMiles: 0 });
      const consent = key ? syntheticGrant : Object.fromEntries(Object.keys(syntheticGrant).map(k => [k, 'denied']));
      const params = { [key]: 'TEST-STRICT', utm_source: 'testsearch', utm_medium: 'testclick',
        utm_campaign: 'testparty', utm_term: 'safeterm', utm_content: 'hero_a' };
      const touch = key ? { at: Date.now() - 500, params } : null;
      const { reply, audit } = await post(quote, {
        quoteRequestIdempotencyKey: 'qrq_' + crypto.randomUUID(), source_page: planner, email: 'fixture@example.test',
        consentAcknowledgement: true, consent_to_contact: true, wave4: { consent, first: touch, latest: touch },
      });
      assert.deepEqual(audit.attribution, key ? Object.keys(params).sort() : []);
      if (key) {
        const { lead_id, conversion_permit } = reply;
        const result = await post(claim, { lead_id, conversion_permit });
        assert(result.audit.replayRejected && result.audit.accepted === 1);
      } else assert.equal(audit.issued, 0);
    });
  }
}

try {
  const mode = process.argv[2];
  assert(mode === '--self-test' || (mode === '--pipe' && !process.stdin.isTTY && !process.stdout.isTTY));
  const script = await bundleHandlers();
  if (mode === '--self-test') {
    await selfTest(script);
    console.log('PASS workerd D1, 3 grants, 3 rejected replays, 1 denial, 0 outbound requests');
  } else {
    await runCase(script, async send => {
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
      for await (const line of input) process.stdout.write(JSON.stringify(await send(JSON.parse(line))) + '\n');
    });
  }
} catch (error) {
  // Even assertion diffs and runtime errors can contain a permit or a payload.
  const line = error.stack?.match(/stage-a-workerd\.mjs:(\d+):/)?.[1] ?? 'unknown';
  console.error('FAIL isolated workerd check at line ' + line);
  process.exitCode = 1;
}
