import assert from 'node:assert/strict';

// Only the two synthetic Miniflare databases owned by the handoff test are used.
// 0002–0004 are absent. Reconstruct the pre-0005 columns from the compatibility
// table in 0007 and enforce the legacy projection's request key constraint.
function predecessor(sql) {
  const boundary = sql.search(/,\s*landing_page TEXT\s*,/);
  assert.ok(boundary > 0, 'Missing 0005 boundary in quote_requests compatibility DDL');
  const columns = sql.slice(0, boundary);
  assert.match(columns, /CREATE TABLE IF NOT EXISTS quote_requests \(/);
  assert.match(columns, /idempotency_key TEXT NOT NULL UNIQUE,/);
  return columns.replace('idempotency_key TEXT NOT NULL UNIQUE',
    "$& CHECK (idempotency_key GLOB 'qrq_*')") + '\n);';
}

const schema = async db => (await db.prepare(
  'SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name',
).all()).results;

export async function seedIntakeSchema({ db, sidecar, migrate, intake, projection }) {
  assert.notEqual(db, sidecar);
  await migrate(db, '../migrations/d1/0001_d1_availability_source.sql');
  await migrate(db, intake, predecessor);
  await migrate(db, '../migrations/d1/0005_closed_loop_ads_attribution_outbox.sql');
  await migrate(sidecar, '../migrations/d1/0006_outcome_measurement_sidecar.sql');
  await migrate(db, intake);
  await migrate(db, projection);

  const tables = async connection => (await schema(connection))
    .filter(row => row.type === 'table' && !/^(sqlite_|_cf_)/.test(row.name)).map(row => row.name);
  assert.deepEqual(await tables(sidecar), ['lead_attribution_insert_audit_v1', 'lead_attribution_v1']);
  assert.ok(!(await tables(db)).some(name => name.startsWith('lead_attribution_')));
}

// DDL compatibility only. Leave the new tables empty and retain them during
// the simulated 0009 reversal so an unrelated schema change cannot go unnoticed.
export async function verifySchema0010({ db, sidecar, migrate, state, before }) {
  const ledger = 'stripe_payment_ledger_v1';
  const outbox = 'stripe_writeback_outbox_v1';
  const added = row => row.tbl_name === ledger || row.tbl_name === outbox;
  const prior = await schema(db);
  const attribution = await schema(sidecar);
  assert.ok(!prior.some(added));
  let installed;
  for (let pass = 0; pass < 2; pass++) {
    await migrate(db, '../migrations/d1/0010_payment_receipts.sql');
    const current = await schema(db);
    assert.deepEqual(current.filter(row => !added(row)), prior);
    assert.deepEqual(await schema(sidecar), attribution);
    assert.deepEqual(await state(), before);
    if (pass === 0) installed = current;
    else assert.deepEqual(current, installed);
    for (const table of [ledger, outbox]) {
      const objects = current.filter(row => row.tbl_name === table);
      assert.ok(objects.some(row => row.type === 'table' && row.name === table && /\) STRICT$/i.test(row.sql)));
      const triggers = objects.filter(row => row.type === 'trigger').map(row => row.name);
      const expected = ['no_delete', 'no_update', 'once'];
      if (table === ledger) expected.push('queue');
      assert.deepEqual(triggers, expected.map(suffix => table + '_' + suffix));
      assert.equal(await db.prepare('SELECT count(*) AS n FROM ' + table).first('n'), 0);
    }
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  }
}
