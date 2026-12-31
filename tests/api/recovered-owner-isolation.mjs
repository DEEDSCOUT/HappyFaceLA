// A different binding object is not proof of a different store. All mutations
// below affect only disposable synthetic fixtures after a successful recovery.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fixture, key } from './continuity-fixture.mjs';
import { recoverResumedEffect } from '../../src/lib/quote-request/intake-recovery.ts';

const schema = readFileSync(new URL('./continuity-private.sql', import.meta.url), 'utf8');
for (const kind of ['lead', 'quote']) {
  const run = (title, check) => test(kind + ' resumed receipt ' + title, async t => {
    const f = fixture(t, kind);
    f.stores.receiver.fault = 'before';
    assert.equal((await f.send(key())).status, 503);
    f.restart();
    const { ticket } = f.retained()[0];
    assert.equal(await f.resume(ticket), 'stored');
    f.restart();
    const { receiver, first, rescue } = f.stores;
    const target = { websiteLeadId: ticket, effect: 'owner', expectedVersion: 0 };
    const env = { INTAKE_CONTINUITY_D1: first, INTAKE_RESCUE_D1: rescue, PHASE2A_DISPATCH_ENABLED: 'true' };
    let reads = 0;
    const adapter = {
      kind: 'gmail', address: 'owner@example.test',
      async read() { reads++; return { status: 'unknown' }; },
      project() { throw Error('Unexpected projection'); },
    };
    const observe = async overrides => {
      const before = reads;
      assert.equal(await recoverResumedEffect(receiver, { ...env, ...overrides }, target, adapter), 'uncertain');
      return reads - before;
    };
    assert.equal(await observe(), 1);
    await check(f, observe);
    f.count(1, 0);
    assert.equal(f.rows('receiver', 'website_intake_evidence').length, 0);
  });

  run('rejects different handles to the same private journal', async (f, observe) => {
    assert.equal(await observe({ INTAKE_RESCUE_D1: { ...f.stores.first } }), 0);
  });

  for (const role of ['first', 'rescue']) {
    run('rejects a ' + role + ' journal collocated with the receiver', async (f, observe) => {
      const { receiver } = f.stores;
      receiver.sql.exec(schema);
      const insert = receiver.sql.prepare('INSERT INTO intake_continuity_v1 VALUES(?,?,?,?,?,?,?,?,?)');
      for (const row of f.rows(role)) insert.run(...Object.values(row));
      const binding = role === 'first' ? 'INTAKE_CONTINUITY_D1' : 'INTAKE_RESCUE_D1';
      assert.equal(await observe({ [binding]: { ...receiver } }), 0);
    });
  }

  run('rejects disagreement in the settled rescue identity', async (f, observe) => {
    f.stores.rescue.sql.exec("UPDATE intake_continuity_v1 SET owner_hash='request_other'");
    assert.equal(await observe(), 0);
  });

  const defects = {
    effects: "DELETE FROM website_intake_effects WHERE effect='sheet'",
    capacity: 'UPDATE website_intake_capacity SET participating_children=22',
    ...(kind === 'quote' ? { legacy: "UPDATE quote_requests SET customer_email='wrong@example.test'" } : {}),
  };
  for (const [name, sql] of Object.entries(defects)) {
    run('requires the ' + name + ' projection to remain intact after retirement', async (f, observe) => {
      f.stores.receiver.sql.exec('SAVEPOINT projection');
      f.stores.receiver.sql.exec(sql);
      try {
        assert.equal(await observe(), 0);
      } finally {
        f.stores.receiver.sql.exec('ROLLBACK TO projection; RELEASE projection');
      }
    });
  }
}
