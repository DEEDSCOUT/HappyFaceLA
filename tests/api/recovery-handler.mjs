// Private subprocess for intake-recovery.py. No sockets, dispatch or writable files.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createDb } from '../../scripts/phase2a-db.mjs';
import { onRequest } from '../../functions/api/quote-request.ts';

for (const right of ['net', 'fs.write', 'child', 'worker']) assert.equal(process.permission.has(right), false);
const hostname = 'happyfacesla.com', origin = 'https://' + hostname;
const tokens = new Set();
globalThis.fetch = async (url, init) => {
  assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
  const token = init.body.get('response');
  assert.ok(token && !tokens.has(token));
  tokens.add(token);
  return Response.json({success:true, hostname, action:'intake_v2'});
};

const db = createDb(), { sql } = db;
for (const migration of ['0008_quote_projection_key', '0009_web_conversion_handoffs',
  '0010_payment_receipts', '0011_intake_capacity_v2', '0012_intake_quote_options']) {
  sql.exec(readFileSync('migrations/d1/' + migration + '.sql', 'utf8'));
}
const env = {
  AVAILABILITY_D1: db, HFLA_INTAKE_V2_ENABLED: 'true', PHASE2A_DISPATCH_ENABLED: 'false',
  TURNSTILE_SECRET_KEY: crypto.randomUUID(), TURNSTILE_HOSTNAME: hostname,
};
const count = table => sql.prepare('SELECT count(*) AS n FROM ' + table).get().n;
for await (const body of createInterface({input:process.stdin})) {
  const request = new Request(origin + '/api/quote-request', {method:'POST', body,
    headers:{origin, 'sec-fetch-site':'same-origin', 'content-type':'application/json', 'cf-connecting-ip':'192.0.2.2'}});
  const response = await onRequest({request, env});
  const receipts = count('website_intake');
  assert.equal(count('website_intake_capacity'), receipts);
  assert.equal(count('quote_requests'), receipts);
  assert.equal(count('website_intake_effects'), receipts * 3);
  assert.equal(count('web_conversion_handoffs_v1') + count('stripe_payment_ledger_v1') +
    count('stripe_writeback_outbox_v1') + count("website_intake WHERE dispatch_state!='disabled'"), 0);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  process.stdout.write(JSON.stringify({status:response.status, reply:await response.json(), receipts}) + '\n');
}
sql.close();
