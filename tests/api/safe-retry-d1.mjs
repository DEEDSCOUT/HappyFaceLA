// Private local bridge for safe-retry.py. Exact Pages handlers, disposable workerd
// and D1, synthetic challenges. Never print a body, request key or receipt.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare, Response as LocalResponse } from 'miniflare';
import { seedIntakeSchema } from './fixture-intake-schema.mjs';

const origin = 'https://happyfacesla.com';
const host = new URL(origin).hostname;
const route = '/api/quote-request';
const token = 'cf-turnstile-response';

async function migrate(db, path, transform = s => s) {
  const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const queries = [];
  let sql = '';
  for (const raw of transform(source).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('--')) continue;
    sql += line + '\n';
    if (sql.startsWith('CREATE TRIGGER') ? line !== 'END;' : !line.endsWith(';')) continue;
    queries.push(db.prepare(sql));
    sql = '';
  }
  assert.equal(sql, '');
  const results = await db.batch(queries);
  assert(results.length === queries.length && results.every(row => row.success));
}

async function bundle(previous) {
  const oldPath = JSON.stringify(join(previous, 'functions/api/quote-request.ts').replaceAll('\\', '/'));
  const source = [
    'import {onRequest as legacy} from ' + oldPath + ';',
    "import {onRequest as current} from '../../functions/api/quote-request.ts';",
    'export default { async fetch(input, env) {',
    '  const {hostname,pathname,search} = new URL(input.url);',
    "  if(hostname!=='127.0.0.1' || input.method!=='POST' || search || !['/old','/new'].includes(pathname))",
    '    return new Response(null,{status:403});',
    "  const handler = pathname==='/old' ? legacy : current;",
    "  const request = new Request('" + origin + route + "', input);",
    '  const tasks=[];',
    '  const response=await handler({request,env,waitUntil:p=>tasks.push(p)});',
    '  await Promise.all(tasks);',
    '  return response;',
    '}};',
  ].join('\n');
  const result = await build({ format: 'esm', bundle: true, write: false, logLevel: 'silent',
    stdin: { resolveDir: import.meta.dirname, contents: source } });
  return result.outputFiles[0].text;
}

async function run() {
  assert(process.argv[2] === '--pipe' && process.argv.length === 4 && !process.stdin.isTTY && !process.stdout.isTTY);
  const secret = randomUUID();
  const expected = new Set(), consumed = new Set();
  let blocked = 0;
  mkdirSync('.agent', { recursive: true });
  const base = realpathSync('.agent');
  assert.equal(dirname(base), realpathSync('.'));
  const scratch = mkdtempSync(join(base, 'safe-retry-'));
  const spec = {
    script: await bundle(resolve(process.argv[3])), modules: true, host: '127.0.0.1', port: 0, cf: false,
    compatibilityDate: '2024-09-23', d1Persist: scratch,
    d1Databases: ['AVAILABILITY_D1', 'OUTCOME_MEASUREMENT_D1'], log: new Log(LogLevel.NONE),
    handleRuntimeStdio(stdout, stderr) { stdout.resume(); stderr.resume(); },
    bindings: { TURNSTILE_SECRET_KEY: secret, TURNSTILE_HOSTNAME: host, HFLA_INTAKE_V2_ENABLED: 'true',
      PHASE2A_DISPATCH_ENABLED: 'false', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
      WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'true' },
    async outboundService(req) {
      if (req.url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify' && req.method === 'POST') {
        const data = new URLSearchParams(await req.text());
        if (data.get('secret') === secret && expected.delete(data.get('response'))) {
          consumed.add(data.get('response'));
          return LocalResponse.json({ success: true, hostname: host, action: 'intake_v2' });
        }
      }
      blocked++;
      return new LocalResponse(null, { status: 403 });
    },
  };
  let worker, db, sidecar;
  async function start() {
    worker = new Miniflare(spec);
    db = await worker.getD1Database('AVAILABILITY_D1');
    sidecar = await worker.getD1Database('OUTCOME_MEASUREMENT_D1');
  }
  const rows = async (conn, table) => (await conn.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()).results;
  async function snapshot() {
    const state = {};
    for (const table of ['website_intake', 'website_intake_effects', 'website_intake_capacity', 'quote_requests',
      'website_intake_evidence', 'web_conversion_handoffs_v1', 'stripe_payment_ledger_v1', 'stripe_writeback_outbox_v1',
      'google_ads_offline_conversion_outbox', 'slot_holds']) state[table] = await rows(db, table);
    for (const table of ['lead_attribution_v1', 'lead_attribution_insert_audit_v1']) state[table] = await rows(sidecar, table);
    const count = state.website_intake.length;
    assert.equal(state.website_intake_effects.length, 3 * count);
    assert.equal(state.website_intake_capacity.length, count);
    assert.equal(state.quote_requests.length, count);
    for (const table of Object.keys(state).slice(4)) assert.equal(state[table].length, 0);
    for (const row of state.website_intake) {
      assert.equal(row.key_kind, 'client');
      assert.equal(row.dispatch_state, 'disabled');
      const saved = JSON.parse(row.canonical_payload_json);
      const id = row.website_lead_id;
      assert.equal(saved.leadId, id);
      assert.equal(state.quote_requests.find(q => q.lead_id === id)?.canonical_payload_json, row.canonical_payload_json);
      const capacity = state.website_intake_capacity.find(c => c.website_lead_id === id);
      assert.equal(capacity.requested_start_time, saved.intakeV2.event.startTime);
      assert.equal(capacity.requested_end_time, saved.intakeV2.event.endTime);
      assert.deepEqual(JSON.parse(capacity.coverage_choices_json), saved.intakeV2.coverageChoices);
      const effects = state.website_intake_effects.filter(e => e.website_lead_id === id);
      assert.deepEqual(effects.map(e => e.effect).sort(), ['crm', 'owner', 'sheet']);
      assert(effects.every(e => e.state === 'pending'));
    }
    return state;
  }
  async function post({ server, body, headers }) {
    assert(['old', 'new'].includes(server));
    assert.equal(headers.origin, origin);
    assert(Object.keys(headers).every(k => ['origin','content-type','sec-fetch-site','sec-fetch-mode','sec-fetch-dest',
      'referer','sec-gpc'].includes(k)));
    assert(body[token] && !expected.has(body[token]) && !consumed.has(body[token]));
    expected.add(body[token]);
    const response = await worker.dispatchFetch('http://127.0.0.1/' + server,
      { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const reply = await response.json();
    assert(!reply.conversion_eligible && !reply.conversion_permit && !reply.delivery_verified);
    assert(!reply.ownerNotificationSent && !reply.sheetWritten && !reply.crmPosted);
    if (!response.ok) {
      assert(!reply.ok && !reply.received && !reply.persisted && !reply.ownerNotificationQueued);
      for (const key of ['leadId', 'lead_id', 'website_lead_id', 'duplicate']) assert(!Object.hasOwn(reply, key));
    }
    return { status: response.status, reply };
  }
  try {
    await start();
    await seedIntakeSchema({ db, sidecar, migrate, intake: '../migrations/d1/0007_phase2a_intake.sql',
      projection: '../migrations/d1/0008_quote_projection_key.sql' });
    for (const file of ['0009_web_conversion_handoffs','0010_payment_receipts','0011_intake_capacity_v2',
      '0012_intake_quote_options']) await migrate(db, '../migrations/d1/' + file + '.sql');
    let before = await snapshot();
    for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
      const orders = JSON.parse(line);
      assert(Array.isArray(orders) && orders.length <= 4);
      const responses = await Promise.all(orders.map(post));
      assert.equal(blocked + expected.size, 0);
      const writes = responses.filter(r => r.reply.persisted && !r.reply.duplicate);
      const after = await snapshot();
      if (!writes.length) assert.deepEqual(after, before);
      assert.equal(after.website_intake.length, before.website_intake.length + writes.length);
      for (const { reply } of writes) assert(after.website_intake.some(r => r.website_lead_id === reply.leadId));
      for (const order of orders) {
        const serialized = JSON.stringify(after);
        assert(!serialized.includes(order.body[token]) && !serialized.includes(order.body.quoteRequestIdempotencyKey));
      }
      if (!orders.length) {
        await worker.dispose();
        await start();
        assert.deepEqual(await snapshot(), after);
        assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
      }
      before = after;
      process.stdout.write(JSON.stringify({ responses, receipts: after.website_intake.length, blocked }) + '\n');
    }
  } finally {
    await worker?.dispose();
    assert.equal(realpathSync(scratch), scratch);
    assert(dirname(scratch) === base && /^safe-retry-[\w-]{6}$/.test(basename(scratch)));
    rmSync(scratch, { recursive: true });
  }
}
try { await run(); }
catch (error) {
  const line = error.stack?.match(/safe-retry-d1\.mjs:(\d+):/)?.[1] ?? 'unknown';
  console.error('FAIL local D1 checks at line ' + line);
  process.exitCode = 1;
}
