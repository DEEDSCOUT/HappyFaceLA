// One private pipe, one browser case, two disposable D1 databases.
// All Pages code runs inside workerd. Only the challenge service is simulated.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare, Response as LocalResponse } from 'miniflare';
import { seedIntakeSchema } from './fixture-intake-schema.mjs';

const origin = 'https://happyfacesla.com';
const hostname = new URL(origin).hostname;
const planner = '/plan-my-party/';
const quote = '/api/quote-request', claim = '/api/conversion-handoff';
const siteverify = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const challenge = 'offline-widget-v2-synthetic-response';
const fields = ['gclid', 'gbraid', 'wbraid', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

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
  const result = await db.batch(statements);
  assert(result.length === statements.length && result.every(row => row.success));
}

async function bundleHandlers() {
  const bundle = await build({
    format: 'esm', bundle: true, write: false, logLevel: 'silent',
    stdin: { resolveDir: import.meta.dirname, contents: `
      import {onRequest as quote} from '../../functions/api/quote-request.ts';
      import {onRequest as claim} from '../../functions/api/conversion-handoff.ts';
      export default {async fetch(input, env) {
        const {hostname, pathname, search} = new URL(input.url);
        if (hostname !== '127.0.0.1' || input.method !== 'POST' || search ||
            !['${quote}', '${claim}'].includes(pathname)) return new Response(null, {status:403});
        const handler = pathname === '${quote}' ? quote : claim;
        const request = new Request('${origin}' + pathname, input);
        const pending = [];
        const response = await handler({request, env, waitUntil: p => pending.push(p)});
        await Promise.all(pending);
        return response;
      }};
    ` },
  });
  return bundle.outputFiles[0].text;
}

async function verifyReceipt(db, sidecar, body, reply) {
  const { consent, first, latest } = body.wave4;
  const granted = consent.ad_storage === 'granted' && consent.ad_user_data === 'granted' &&
    consent.analytics_storage === 'granted';
  assert(reply.received && reply.persisted && reply.duplicate === false);
  assert.equal(reply.conversion_eligible, granted);
  assert.equal(Object.hasOwn(reply, 'conversion_permit'), granted);
  for (const flag of ['notification_ack', 'sheet_ack', 'crm_ack', 'delivery_verified']) assert.equal(reply[flag], false);
  const row = await db.prepare(`SELECT i.website_lead_id, i.route, i.source_page AS page, i.canonical_payload_json,
    c.participating_children, c.booking_minutes, c.children_per_artist, c.selected_artists, c.selected_capacity,
    q.service_window_minutes, q.required_artist_count, q.landing_page, q.first_landing_page, q.submit_landing_page,
    q.source_page, ${fields.flatMap(k => ['q.' + k, 'q.first_' + k, 'q.submit_' + k]).join(',')}
    FROM website_intake i JOIN quote_requests q ON q.lead_id = i.website_lead_id
    JOIN website_intake_capacity c ON c.website_lead_id = i.website_lead_id
    WHERE i.key_kind = 'client' AND i.canonical_payload_json = q.canonical_payload_json`).first();
  assert.equal(row.route, quote);
  assert(!row.canonical_payload_json.includes(challenge));
  const saved = JSON.parse(row.canonical_payload_json);
  for (const path of [row.page, row.source_page, saved.sourcePage]) assert.equal(path, planner);
  for (const path of [row.landing_page, row.first_landing_page, row.submit_landing_page]) {
    assert.equal(path, granted ? planner : null);
  }
  for (const id of [row.website_lead_id, saved.leadId, reply.leadId, reply.website_lead_id]) assert.equal(id, reply.lead_id);
  assert.equal(saved.systemEstimatedTotalCents, null);
  assert.equal(saved.systemRetainerCents, null);
  assert.deepEqual(saved.wave4, body.wave4);
  const { version, inquiryType, coverageChoice, event, projection } = saved.intakeV2;
  assert.deepEqual([version, inquiryType, coverageChoice], ['2', 'quote', 'recommended']);
  assert.deepEqual([event.services, event.children, event.startTime, event.endTime], [['face-painting'], 40, '09:00', '11:00']);
  assert.deepEqual([projection.bookingMinutes, projection.minutesPerChild, projection.childrenPerArtist], [120, 5, 24]);
  assert.equal(projection.options.find(option => option.id === coverageChoice).artists, 2);
  assert.deepEqual(
    [row.participating_children, row.booking_minutes, row.children_per_artist,
      row.selected_artists, row.selected_capacity, row.service_window_minutes, row.required_artist_count],
    [40, 120, 24, 2, 48, 120, 2],
  );

  const rows = (await sidecar.prepare(`SELECT source_lead_id, source_system, source_page, landing_page, capture_state,
    ${fields.join(',')} FROM lead_attribution_v1`).all()).results;
  assert.equal(rows.length, Number(granted));
  assert.equal(await sidecar.prepare(`SELECT count(*) AS n FROM lead_attribution_insert_audit_v1
    JOIN lead_attribution_v1 USING (source_lead_id,source_system,record_sha256,capture_state)`).first('n'), rows.length);
  if (granted) {
    assert.equal(rows[0].source_lead_id, reply.lead_id);
    assert.equal(rows[0].source_system, 'HFLA_PLAN_MY_PARTY');
    assert.equal(rows[0].source_page, planner);
    assert.equal(rows[0].landing_page, planner);
    assert.equal(rows[0].capture_state, 'CAPTURED');
  }
  for (const key of fields) {
    const value = latest?.params[key] ?? null;
    assert.equal(row[key], value);
    assert.equal(row['submit_' + key], value);
    assert.equal(row['first_' + key], first?.params[key] ?? null);
    assert.equal(rows[0]?.[key] ?? null, value);
  }
}

async function run() {
  assert(process.argv[2] === '--pipe' && !process.stdin.isTTY && !process.stdout.isTTY);
  const secret = randomUUID();
  const tokens = [challenge, challenge + '-retry'];
  let verified = 0, blocked = 0;
  const worker = new Miniflare({
    script: await bundleHandlers(), modules: true, host: '127.0.0.1', port: 0, cf: false,
    compatibilityDate: '2024-09-23', d1Persist: 'memory:',
    d1Databases: ['AVAILABILITY_D1', 'OUTCOME_MEASUREMENT_D1'], log: new Log(LogLevel.NONE),
    handleRuntimeStdio(stdout, stderr) { stdout.resume(); stderr.resume(); },
    bindings: {
      HFLA_INTAKE_V2_ENABLED: 'true', TURNSTILE_HOSTNAME: hostname, TURNSTILE_SECRET_KEY: secret,
      PHASE2A_DISPATCH_ENABLED: 'false', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
      WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true',
    },
    async outboundService(request) {
      if (request.url === siteverify && request.method === 'POST' && verified < tokens.length) {
        const params = new URLSearchParams(await request.text());
        if (params.get('secret') === secret && params.get('response') === tokens[verified]) {
          verified++;
          return LocalResponse.json({ success: true, hostname, action: 'intake_v2', 'error-codes': [] });
        }
      }
      blocked++;
      return new LocalResponse(null, { status: 403 });
    },
  });
  try {
    const db = await worker.getD1Database('AVAILABILITY_D1');
    const sidecar = await worker.getD1Database('OUTCOME_MEASUREMENT_D1');
    await seedIntakeSchema({ db, sidecar, migrate,
      intake: '../migrations/d1/0007_phase2a_intake.sql', projection: '../migrations/d1/0008_quote_projection_key.sql' });
    await migrate(db, '../migrations/d1/0009_web_conversion_handoffs.sql');
    await migrate(db, '../migrations/d1/0011_intake_capacity_v2.sql');
    await migrate(db, '../migrations/d1/0012_intake_quote_options.sql');
    const ledger = () => db.prepare(`SELECT immutable_lead_id, conversion_stage, issued_at, permit_sha256, accepted_at
      FROM web_conversion_handoffs_v1`).first();
    let receipt, replayRejected = false;
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const { path, headers, body } = JSON.parse(line);
      assert(path === quote || path === claim);
      assert(Object.keys(headers).every(k => ['origin', 'content-type', 'sec-fetch-site', 'referer'].includes(k)));
      assert.equal(headers.origin, origin);
      const post = async (payload = body) => {
        const result = await worker.dispatchFetch('http://127.0.0.1' + path,
          { method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual' });
        assert.equal(result.status, 200);
        assert.equal(result.headers.get('cache-control'), 'no-store');
        const reply = await result.json();
        assert.equal(reply.ok, true);
        return reply;
      };
      const reply = await post();
      if (path === quote) {
        assert(!receipt && verified === 1);
        receipt = reply;
        await verifyReceipt(db, sidecar, body, reply);
        const pending = await ledger();
        if (receipt.conversion_eligible) {
          assert.equal(pending.immutable_lead_id, reply.lead_id);
          assert.equal(pending.conversion_stage, 'web-lead-received');
          assert.equal(pending.permit_sha256, createHash('sha256').update(reply.conversion_permit).digest('hex'));
          assert.equal(pending.accepted_at, null);
        } else assert.equal(pending, null);

        // Retry with a fresh synthetic widget token. The receipt must be the
        // same and the original permit must never be reissued or consumed.
        const duplicate = await post({ ...body, 'cf-turnstile-response': tokens[1] });
        assert(duplicate.duplicate && duplicate.persisted && duplicate.lead_id === receipt.lead_id);
        assert.equal(duplicate.conversion_eligible, false);
        assert(!Object.hasOwn(duplicate, 'conversion_permit'));
        assert.deepEqual(await ledger(), pending);
      } else {
        assert(!replayRejected && receipt?.conversion_eligible);
        assert.deepEqual(body, { lead_id: receipt.lead_id, conversion_permit: receipt.conversion_permit });
        assert.equal(reply.accepted, true);
        assert.equal(reply.lead_id, receipt.lead_id);
        assert.equal(reply.conversion_stage, 'web-lead-received');
        const accepted = await ledger();
        assert.equal(accepted.immutable_lead_id, receipt.lead_id);
        assert.equal(accepted.permit_sha256, null);
        assert(accepted.accepted_at >= accepted.issued_at && accepted.accepted_at < accepted.issued_at + 300);
        assert.deepEqual(await post(), { ok: true, accepted: false });
        assert.deepEqual(await ledger(), accepted);
        replayRejected = true;
      }
      const counts = await db.prepare(`SELECT
        (SELECT count(*) FROM website_intake) receipts, (SELECT count(*) FROM quote_requests) quotes,
        (SELECT count(*) FROM website_intake_capacity) plans,
        (SELECT count(*) FROM web_conversion_handoffs_v1) issued,
        (SELECT count(*) FROM web_conversion_handoffs_v1 WHERE accepted_at IS NOT NULL AND permit_sha256 IS NULL) accepted,
        (SELECT count(*) FROM website_intake WHERE dispatch_state <> 'disabled') dispatched,
        (SELECT count(*) FROM google_ads_offline_conversion_outbox) queued, (SELECT count(*) FROM slot_holds) holds`).first();
      assert.deepEqual(counts, { receipts: 1, quotes: 1, plans: 1, issued: Number(receipt.conversion_eligible),
        accepted: Number(replayRejected), dispatched: 0, queued: 0, holds: 0 });
      assert.equal(verified, 2);
      assert.equal(blocked, 0);
      process.stdout.write(JSON.stringify({ reply, counts, replayRejected }) + '\n');
    }
    assert(receipt && replayRejected === receipt.conversion_eligible);
  } finally {
    await worker.dispose();
    assert.equal(blocked, 0);
  }
}

try {
  await run();
} catch (error) {
  // Suppress assertion diffs, payloads, IDs and challenge/permit values.
  const line = error.stack?.match(/v2-conversion-workerd\.mjs:(\d+):/)?.[1] ?? 'unknown';
  console.error('FAIL local V2 workerd line ' + line);
  process.exitCode = 1;
}
