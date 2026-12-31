// An original failure can occur in any store. A completed private restore
// must leave matching non-contact tickets after reopening both journals.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, key } from './continuity-fixture.mjs';
import { recoverResumedEffect } from '../../src/lib/quote-request/intake-recovery.ts';

const offline = {
  prepare() { throw Error('Synthetic disconnected store'); },
  async batch() { throw Error('Synthetic disconnected store'); },
};

for (const kind of ['lead', 'quote']) {
  for (const failed of ['receiver', 'primary', 'rescue']) {
    test(kind + ' private recovery after ' + failed + ' failure requires the original rescue receipt', async t => {
      const f = fixture(t, kind);
      const env = {};
      if (failed === 'receiver') f.stores.receiver.fault = 'before';
      if (failed === 'primary') env.INTAKE_CONTINUITY_D1 = offline;
      if (failed === 'rescue') env.INTAKE_RESCUE_D1 = offline;
      assert.equal((await f.send(key(), {}, { env })).status, 503);
      f.restart();
      f.count(0);
      const { ticket } = f.retained()[0];
      assert.equal(await f.resume(ticket), 'stored');
      f.restart();
      f.count(1, 0);
      const original = f.rows('first').find(row => row.ticket === ticket);
      const backup = f.rows('rescue').find(row => row.ticket === ticket);
      assert.equal(original.status, 'settled');
      assert.equal(original.payload, null);
      assert.equal(backup?.status, 'settled');
      assert.equal(backup.payload, null);
      assert.deepEqual(backup, original);
      assert.equal(f.rows('rescue').length, 1, 'the operator marker belongs only in the primary');
      assert.equal(f.retained().length, 0);

      let reads = 0;
      const adapter = {
        kind: 'gmail', address: 'owner@example.test',
        async read() { reads++; return { status: 'unknown' }; },
        project() { throw Error('Unexpected projection'); },
      };
      const observe = () => recoverResumedEffect(f.stores.receiver, {
        INTAKE_CONTINUITY_D1: f.stores.first, INTAKE_RESCUE_D1: f.stores.rescue, PHASE2A_DISPATCH_ENABLED: 'true',
      }, { websiteLeadId: ticket, effect: 'owner', expectedVersion: 0 }, adapter);
      assert.equal(await observe(), 'uncertain');
      assert.equal(reads, 1);
      f.stores.rescue.sql.exec('SAVEPOINT disagreement');
      const changed = f.stores.rescue.sql.prepare(
        "UPDATE intake_continuity_v1 SET owner_hash='request_other' WHERE ticket=?",
      ).run(ticket);
      assert.equal(changed.changes, 1);
      assert.equal(await observe(), 'uncertain');
      assert.equal(reads, 1, 'a changed rescue identity must block the independent read');
      f.stores.rescue.sql.exec('ROLLBACK TO disagreement; RELEASE disagreement');
      const removed = f.stores.rescue.sql.prepare('DELETE FROM intake_continuity_v1 WHERE ticket=?').run(ticket);
      assert.equal(removed.changes, 1);
      f.restart();
      assert.equal(await observe(), 'uncertain');
      assert.equal(reads, 1, 'missing rescue ticket must block the next independent read');
      assert.equal(f.rows('receiver', 'website_intake_evidence').length, 0);
      f.count(1, 0);
    });
  }
}
