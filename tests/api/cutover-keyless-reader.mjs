// A stale keyless handler may perform a fallback SELECT when the INSERT has
// no candidate rows. A write fence alone cannot establish receipt privacy.
import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, kinds, refused, saved } from './cutover-fixture.mjs';

export function delayedReaderContract(activate) {
  for (const kind of kinds) {
    test(kind + ' stale keyless JSON cannot retrieve a new protected keyless receipt by content', async t => {
      const f = fixture(t, kind);
      const finishOld = await f.delayOld(undefined);
      await activate(f.db);
      const current = await f.send(undefined);
      saved(current);
      const before = f.state(1);
      const stale = await finishOld();
      assert(before === f.state(1), 'Stale keyless request inserted a new lead');
      assert(!JSON.stringify(stale).includes(current.data.lead_id), 'Stale keyless JSON exposed another receipt');
      refused(stale, 503, false);
      refused(await f.send(undefined));
      assert(before === f.state(1));
    });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  delayedReaderContract(() => {});
}
