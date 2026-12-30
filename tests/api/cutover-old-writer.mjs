// This file checks the storage prerequisite separately from handler behavior.
// Running it directly uses the actual unguarded schema and must expose the
// delayed-writer hazard. An isolated rehearsal can supply its local transition
// to the same assertions. No migration, binding or live command lives here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, granted, kinds, ordinary, refused, saved, separate } from './cutover-fixture.mjs';

export function staleWriterContract(activate) {
  for (const kind of kinds) {
    for (const scenario of ['pending', 'claimed', 'legacy alias', 'overtaking retry']) {
      test(kind + ' old POST finishes after activation, ' + scenario, async t => {
        const f = fixture(t, kind), a = ordinary(), b = ordinary();
        const finishOld = await f.delayOld(b, scenario === 'legacy alias' ? { extra: { fbclid: 'TEST-Other' } } : {});
        await activate(f.db);
        const first = await f.send(a, granted());
        saved(first);
        if (scenario === 'claimed' || scenario === 'overtaking retry') assert(await f.consume(first));
        const before = f.state(1);
        const overtaking = scenario === 'overtaking retry' ? await f.send(b) : null;
        const stale = await finishOld();
        if (overtaking) refused(overtaking);
        refused(stale, 503, false);
        assert(f.state(1) === before, 'A legacy write created another effect or receipt');
        refused(await f.send(b));
        const original = await f.send(a);
        saved(original, true);
        assert(original.data.lead_id === first.data.lead_id);
        assert(f.state(1) === before);
        const distinct = await f.send(separate());
        saved(distinct);
        assert(distinct.data.lead_id !== first.data.lead_id);
        f.state(2);
      });
    }

    test(kind + ' genuinely new stale request fails visibly and protected retry persists once', async t => {
      const f = fixture(t, kind), a = ordinary();
      const finishOld = await f.delayOld(a);
      await activate(f.db);
      const stale = await finishOld();
      refused(stale, 503, false);
      f.state(0);
      const first = await f.send(a);
      saved(first);
      const retry = await f.send(a);
      saved(retry, true);
      assert(retry.data.lead_id === first.data.lead_id);
      f.state(1);
    });

    test(kind + ' stale same-key reader gets only its own exact receipt', async t => {
      const f = fixture(t, kind), a = ordinary();
      const finishOld = await f.delayOld(a);
      await activate(f.db);
      const first = await f.send(a);
      saved(first);
      const before = f.state(1);
      const retry = await finishOld();
      saved(retry, true);
      assert(retry.data.lead_id === first.data.lead_id);
      assert(f.state(1) === before);
    });

    test(kind + ' committed old writer before activation retains original effects and exact replay', async t => {
      const f = fixture(t, kind), a = ordinary();
      const first = await f.send(a, {}, { profile: 'old' });
      saved(first);
      const before = f.state(1);
      await activate(f.db);
      const retry = await f.send(a);
      saved(retry, true);
      assert(retry.data.lead_id === first.data.lead_id);
      refused(await f.send(ordinary()));
      assert(f.state(1) === before);
    });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  staleWriterContract(() => {});
}
