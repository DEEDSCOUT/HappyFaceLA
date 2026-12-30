// Local-only adversarial regression. Restart workerd against the same disposable
// D1 to rule out process-global caches. All diagnostics use counts and statuses.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { build } from 'esbuild';
import { Log, LogLevel, Miniflare, Response as LocalResponse } from 'miniflare';
import { seedIntakeSchema } from './fixture-intake-schema.mjs';

const origin = 'https://happyfacesla.com';
const hostname = new URL(origin).hostname;
const quote = '/api/quote-request', lead = '/api/lead', claim = '/api/conversion-handoff';
const ordinary = () => 'qrq_' + randomUUID();
const separate = () => ordinary().replace(/-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-/,
  section => section.slice(0, 6) + '8' + section.slice(7, 11) + '8' + section.slice(12));
const token = 'cf-turnstile-response';
const consent = state => ({ consent: { ad_storage: state, analytics_storage: state,
  ad_user_data: state, ad_personalization: 'denied' }, first: null, latest: null });
const inquiry = (path, key, state) => ({
  intakeVersion: '2', inquiryType: 'quote',
  ...(path === quote ? { source_page: '/plan-my-party/', quotePolicy: 'capacity-v2.1',
    coverageChoices: ['recommended','limited'] } : { source_page: '/contact/', coverageChoice: 'recommended' }),
  firstName: 'Synthetic', lastName: 'Fixture', email: 'fixture@example.test', phone: '',
  preferredContactMethod: 'email', consent: true, specialRequests: 'No external delivery', honeypot: '',
  eventType: 'birthday-party', eventDate: '2099-03-16', startTime: '15:15', endTime: '16:45', timeUnsure: false,
  locationMode: 'zip_only', city: 'TestCity', street: '', state: '', zip: '90001', venueName: '',
  children: 24, countMode: 'exact', allServices: 'yes', staffingModel: 'multi_skill',
  services: ['face-painting'], gallerySlugs: [], quoteRequestIdempotencyKey: key,
  wave4: consent(state), [token]: randomUUID(),
});

async function migrate(db, file, transform = sql => sql) {
  const source = readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  const statements = [];
  let sql = '';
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
  assert(results.length === statements.length && results.every(row => row.success));
}

const { outputFiles } = await build({
  format: 'esm', bundle: true, write: false, logLevel: 'silent',
  stdin: { resolveDir: import.meta.dirname, contents: [
    "import {onRequest as quote} from '../../functions/api/quote-request.ts';",
    "import {onRequest as lead} from '../../functions/api/lead.ts';",
    "import {onRequest as claim} from '../../functions/api/conversion-handoff.ts';",
    "const routes={'/api/quote-request':quote,'/api/lead':lead,'/api/conversion-handoff':claim};",
    'export default {async fetch(input, env) {',
    '  const {hostname,pathname,search} = new URL(input.url);',
    "  if(hostname!=='127.0.0.1'||input.method!=='POST'||search||!Object.hasOwn(routes,pathname))",
    '    return new Response(null,{status:403});',
    "  const request = new Request('" + origin + "' + pathname, input);",
    '  const pending=[];',
    '  const response=await routes[pathname]({request,env,waitUntil:p=>pending.push(p)});',
    '  await Promise.all(pending);',
    '  return response;',
    '}};',
  ].join('\n') },
});

async function exercise(path, scenario) {
  mkdirSync('.agent', { recursive: true });
  const base = realpathSync('.agent');
  assert.equal(dirname(base), realpathSync('.'));
  const scratch = mkdtempSync(join(base, 'safe-claim-'));
  const secret = randomUUID(), expected = new Set(), sensitive = new Set([secret]);
  let worker, db, sidecar, blocked = 0;
  const start = async () => {
    worker = new Miniflare({
      script: outputFiles[0].text, modules: true, host: '127.0.0.1', port: 0, cf: false,
      compatibilityDate: '2024-09-23', d1Persist: scratch,
      d1Databases: ['AVAILABILITY_D1', 'OUTCOME_MEASUREMENT_D1'], log: new Log(LogLevel.NONE),
      handleRuntimeStdio(stdout, stderr) { stdout.resume(); stderr.resume(); },
      bindings: { HFLA_INTAKE_V2_ENABLED: 'true', TURNSTILE_HOSTNAME: hostname, TURNSTILE_SECRET_KEY: secret,
        PHASE2A_DISPATCH_ENABLED: 'false', WEB_LEAD_CONVERSION_HANDOFF_DB: 'AVAILABILITY_D1',
        WEB_LEAD_CONVERSION_HANDOFF_ENABLED: 'true', OUTCOME_MEASUREMENT_CAPTURE_ENABLED: 'false' },
      async outboundService(req) {
        if (req.url === 'https://challenges.cloudflare.com/turnstile/v0/siteverify' && req.method === 'POST') {
          const params = new URLSearchParams(await req.text());
          if (params.get('secret') === secret && expected.delete(params.get('response')))
            return LocalResponse.json({ success: true, hostname, action: 'intake_v2' });
        }
        blocked++;
        return new LocalResponse(null, {status:403});
      },
    });
    db = await worker.getD1Database('AVAILABILITY_D1');
    sidecar = await worker.getD1Database('OUTCOME_MEASUREMENT_D1');
  };
  async function post(route, payload) {
    if (payload[token]) {
      expected.add(payload[token]);
      for (const value of [payload[token],payload.quoteRequestIdempotencyKey,payload.email,payload.firstName,
        payload.lastName,payload.city,payload.specialRequests]) sensitive.add(value);
    }
    const response = await worker.dispatchFetch('http://127.0.0.1' + route, {
      method: 'POST', redirect: 'manual', body: JSON.stringify(payload),
      headers: { origin, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    if (data.leadId) sensitive.add(data.leadId);
    if (data.conversion_permit) sensitive.add(data.conversion_permit);
    return { status: response.status, data };
  }
  const send = (key, state = 'denied') => post(path, inquiry(path, key, state));
  const verifyRejection = ({ status, data }) => {
    assert.equal(status, 409);
    assert(!data.ok && !data.persisted && !data.received && !data.conversion_eligible && !data.ownerNotificationQueued);
    for (const key of ['leadId','lead_id','website_lead_id','conversion_permit','duplicate']) assert(!Object.hasOwn(data,key));
  };
  const rows = async (conn, name) => (await conn.prepare('SELECT * FROM ' + name + ' ORDER BY rowid').all()).results;
  const snapshot = async count => {
    const state = {};
    for (const table of ['website_intake','website_intake_effects','quote_requests','website_intake_capacity',
      'website_intake_evidence','stripe_payment_ledger_v1','stripe_writeback_outbox_v1','google_ads_offline_conversion_outbox',
      'slot_holds','booking_slot_links','availability_slots','slot_admin_events']) state[table] = await rows(db,table);
    for (const table of ['lead_attribution_v1','lead_attribution_insert_audit_v1']) state[table] = await rows(sidecar,table);
    assert.equal(state.website_intake.length,count);
    assert.equal(state.website_intake_effects.length,count * 3);
    assert.equal(state.quote_requests.length,path === quote ? count : 0);
    assert.equal(state.website_intake_capacity.length,count);
    assert(state.website_intake.every(row => row.dispatch_state === 'disabled'));
    assert(state.website_intake_effects.every(row => row.state === 'pending'));
    for (const table of Object.keys(state).slice(4)) assert.equal(state[table].length,0);
    const audit = await rows(db,'slot_audit_log');
    for (const value of sensitive) assert(!JSON.stringify(audit).includes(value), 'Audit exposed a protected value');
    assert(audit.every(row => !row.slot_id && !row.hold_id && !row.booking_id));
    return JSON.stringify(state);
  };
  try {
    await start();
    await seedIntakeSchema({db,sidecar,migrate,intake:'../migrations/d1/0007_phase2a_intake.sql',
      projection:'../migrations/d1/0008_quote_projection_key.sql'});
    for (const name of ['0009_web_conversion_handoffs','0010_payment_receipts','0011_intake_capacity_v2',
      '0012_intake_quote_options']) await migrate(db,'../migrations/d1/' + name + '.sql');
    const first = ordinary(), lost = ordinary();
    const original = await send(first,'granted');
    assert.equal(original.status,200);
    assert(original.data.persisted && !original.data.duplicate && original.data.conversion_permit);
    const proof = { lead_id:original.data.lead_id, conversion_permit:original.data.conversion_permit };
    const before = await snapshot(1);
    verifyRejection(await send(lost));
    assert((await snapshot(1)) === before, 'Rejection changed the original receipt or delivery state');
    const claimNow = async () => {
      const accepted = await post(claim, proof);
      assert(accepted.status === 200 && accepted.data.accepted);
    };
    if (scenario === 'concurrent') {
      const [retry, , other] = await Promise.all([send(lost),claimNow(),send(lost,'granted')]);
      verifyRejection(retry);
      verifyRejection(other);
    } else await claimNow();
    assert.equal((await post(claim,proof)).data.accepted,false);
    await worker.dispose();
    await start();
    const consumed = await rows(db,'web_conversion_handoffs_v1');
    assert(consumed.length === 1 && consumed[0].accepted_at && consumed[0].permit_sha256 === null);
    assert((await snapshot(1)) === before, 'Changed original intake during claim or restart');
    if (scenario === 'cold' || scenario === 'concurrent') {
      const replay = await Promise.all([send(lost),send(lost,'granted'),send(lost)]);
      assert.deepEqual(replay.map(r => r.status),[409,409,409]);
      replay.forEach(verifyRejection);
      assert((await snapshot(1)) === before, 'Blocked retry became a new inquiry');
    } else {
      const key = scenario === 'unseen' ? ordinary() : separate();
      if (scenario === 'separate') assert.match(key,/^qrq_[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
      const fresh = await send(key);
      assert.equal(fresh.status,200);
      assert(fresh.data.persisted && !fresh.data.duplicate && !fresh.data.conversion_eligible);
      assert(fresh.data.lead_id !== original.data.lead_id);
      const replay = await send(key);
      assert(replay.status === 200 && replay.data.duplicate && replay.data.lead_id === fresh.data.lead_id);
      await snapshot(2);
    }
    const originalReplay = await send(first);
    assert(originalReplay.status === 200 && originalReplay.data.duplicate && !originalReplay.data.conversion_permit);
    assert(originalReplay.data.lead_id === original.data.lead_id);
    assert(JSON.stringify(await rows(db,'web_conversion_handoffs_v1')) === JSON.stringify(consumed));
  } finally {
    await worker?.dispose();
    assert.equal(realpathSync(scratch),scratch);
    assert(dirname(scratch) === base && /^safe-claim-[\w-]{6}$/.test(basename(scratch)));
    rmSync(scratch,{recursive:true});
    assert.equal(blocked + expected.size,0);
  }
}

for (const path of [quote,lead]) {
  for (const scenario of ['cold','concurrent','unseen','separate']) {
    test(path + ' preserves rejected and separate keys after delayed claim, ' + scenario,
      async () => exercise(path,scenario));
  }
}
