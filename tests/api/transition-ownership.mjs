import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fixture, granted, kinds, ordinary, refused, saved } from './cutover-fixture.mjs';
import { activate } from './cutover-rehearsal.mjs';
import { directSwitch, pauseAttribution } from './transition-router.mjs';

const script = new URL('../../scripts/intake-transition.mjs', import.meta.url);
// RED uses the actual switch available on 0451. An import error on a candidate
// is always fatal. No skip or branch on a test outcome.
const candidate = existsSync(script) ? await import(script) : {
  createTransition: directSwitch,
  async promoteTransition(uncontrolled) { await activate(uncontrolled.db); return true; },
};

async function blockedAt(gate, operation) {
  await Promise.race([gate.entered, operation.then(() => assert.fail('Old call completed before the real delay'))]);
}

for (const kind of kinds) {
  const setup = t => candidate.createTransition(t, kind);
  test(kind + ' control: barrier alone loses the original untracked writer', async t => {
    const f = fixture(t, kind);
    const finish = await f.delayOld(ordinary());
    await activate(f.db);
    refused(await finish(), 503, false);
    f.state(0);
  });

  test(kind + ' control: an old untracked keyless fallback can disclose an existing ID', async t => {
    const f = fixture(t, kind);
    const prior = await f.send(undefined, {}, { profile: 'old' });
    saved(prior);
    const finish = await f.delayOld(undefined);
    await activate(f.db);
    const stale = await finish();
    saved(stale, true);
    assert(stale.data.lead_id === prior.data.lead_id);
    f.state(1);
  });

  test(kind + ' control: raw mixed versions can both dispatch the same inquiry', async t => {
    const f = fixture(t, kind);
    const finish = await f.delayOld(ordinary());
    saved(await f.send(ordinary()));
    saved(await finish());
    f.state(2);
  });

  for (const operation of ['reader', 'writer']) {
    test(kind + ' rejects an already running unmanaged ' + operation + ' even with a forged clear report', async t => {
      const f = fixture(t, kind);
      const key = operation === 'writer' ? ordinary() : undefined;
      if (!key) saved(await f.send(undefined, {}, { profile: 'old' }));
      const finish = await f.delayOld(key);
      const activated = await candidate.promoteTransition({
        ...f, active: 0, excludesWriters: true, excludesReaders: true, drained: true, phase: 'draining',
      });
      const result = await finish();
      assert.equal(activated, false, 'A raw fixture cannot prove exclusive admission');
      saved(result, !key);
      f.state(1);
    });
  }

  test(kind + ' first writer needs no retry and a later ordinary key cannot overtake it', async t => {
    const r = setup(t), key = ordinary();
    const gate = r.pauseNext('writer');
    const old = r.submit(kind, { key });
    await blockedAt(gate, old);
    r.seal();
    const early = await r.promote();
    gate.resume();
    const reply = await old;
    saved(reply);
    assert.equal(early, false);
    r.verify(1);
    assert(await r.promote());
    const same = await r.submit(kind, { key, oldMedia: true });
    saved(same, true);
    assert(reply.data.lead_id === same.data.lead_id);
    refused(await r.submit(kind, { key: ordinary() }));
    r.verify(1);
  });

  test(kind + ' the last reader must retire even after a second writer has retired', async t => {
    const r = setup(t);
    const prior = await r.submit(kind, {});
    saved(prior);
    const reader = r.pauseNext('reader');
    const oldRead = r.submit(kind, {});
    await blockedAt(reader, oldRead);
    const writer = r.pauseNext('writer');
    const oldWrite = r.submit(kind, { key: ordinary(), changes: { children: 19 } });
    await blockedAt(writer, oldWrite);
    r.seal();
    writer.resume();
    saved(await oldWrite);
    const early = await r.promote();
    reader.resume();
    const read = await oldRead;
    assert(!JSON.stringify(read).includes(prior.data.lead_id), 'Keyless fallback leaked a prior ID');
    refused(read);
    assert.equal(early, false);
    assert(await r.promote());
    assert.equal(r.evidence().admitted, 3);
    assert.equal(r.evidence().retired, 3);
    assert.equal(r.pending().length, 1);
    r.verify(2);
  });

  test(kind + ' an outstanding old conversion claim blocks promotion and is consumed once', async t => {
    const r = setup(t);
    const first = await r.submit(kind, { key: ordinary(), changes: granted() });
    saved(first);
    const gate = r.pauseNext('claim');
    const claim = r.claim(first);
    await blockedAt(gate, claim);
    r.seal();
    const early = await r.promote();
    gate.resume();
    assert(await claim);
    assert.equal(early, false);
    assert(await r.promote());
    assert.equal(await r.claim(first), false);
    r.verify(1);
  });

  test(kind + ' a dispatched receipt does not retire a delayed waitUntil task', async t => {
    const r = setup(t), gate = pauseAttribution(t);
    const first = r.submit(kind, { key: ordinary(), changes: granted() });
    await blockedAt(gate, first);
    await new Promise(resolve => setImmediate(resolve));
    r.verify(1);
    r.seal();
    const early = await r.promote();
    gate.resume();
    saved(await first);
    assert.equal(early, false);
    assert(await r.promote());
    r.verify(1);
  });

  test(kind + ' a sealed request retains a private immutable copy before replying, even after process loss', async t => {
    const r = setup(t), key = ordinary();
    saved(await r.submit(kind, { key: ordinary() }));
    r.seal();
    const changes = { ...granted(), children: 19, specialRequests: 'Synthetic second party' };
    const reply = await r.submit(kind, { key, changes });
    refused(reply, 503, false);
    changes.children = 1;
    const [{ ticket }] = r.pending();
    assert(ticket && !JSON.stringify(reply).includes(ticket));
    r.restart();
    assert.equal(r.pending()[0].ticket, ticket);
    const digest = createHash('sha256').update(key).digest('hex');
    const stored = await r.recover(ticket, value => value);
    assert(stored.keyDigest === digest && stored.kind === kind && stored.ticket === ticket);
    assert.equal(stored.changes.children, 19);
    assert.equal(stored.changes.specialRequests, 'Synthetic second party');
    assert(!JSON.stringify(stored).includes(key));
    assert(!/wave4|gclid|TEST-Current|utm_|cf-turnstile|permit/.test(JSON.stringify(stored)));
    await assert.rejects(r.recover(ticket, () => { throw Error('interrupted review'); }), /interrupted/);
    assert.equal(r.pending().length, 1);
    assert(await r.promote());
    assert(await r.rollback());
    r.restart();
    assert.equal(r.pending()[0].ticket, ticket);
    r.verify(1);

    // A completely new process can read the private copy but has no authority
    // to route or endorse the original handler. Print no payload or ticket.
    const child = [
      'const { openRecovery, promoteTransition } = await import(process.argv[1]);',
      'const ledger = openRecovery(process.argv[2]);',
      'const [row] = ledger.pending();',
      'const valid = await ledger.recover(row.ticket, item => item.changes.children === 19);',
      'if (!valid || ledger.submit || await promoteTransition(ledger)) process.exitCode = 1;',
      'ledger.close();',
    ].join('\n');
    execFileSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval',
      child, script.href, r.reference], { windowsHide: true, stdio: 'pipe' });
  });

  test(kind + ' rollback keeps admissions protected and both interfaces keep the same receipt', async t => {
    const r = setup(t), key = ordinary();
    const first = await r.submit(kind, { key });
    saved(first);
    r.seal();
    assert(await r.promote());
    refused(await r.submit(kind, { key: ordinary(), oldMedia: true }));
    assert(await r.rollback());
    r.restart();
    refused(await r.submit(kind, { key: ordinary(), oldMedia: true }));
    assert.equal(r.evidence().phase, 'rollback');
    assert.equal(r.evidence().productionReady, false);
    const replay = await r.submit(kind, { key, oldMedia: true });
    saved(replay, true);
    assert(first.data.lead_id === replay.data.lead_id);
    const fresh = await r.submit(kind, { key: ordinary(), changes: { children: 19 }, oldMedia: true });
    saved(fresh);
    r.verify(2);
    assert.equal(r.evidence().admitted, 1);
  });

  test(kind + ' a nested client key cannot smuggle an identity through the synthetic route', async t => {
    const r = setup(t);
    const reply = await r.submit(kind, { changes: { quoteRequestIdempotencyKey: ordinary() } });
    refused(reply, 400, false);
    assert.equal(r.pending().length, 0);
    r.verify(0);
  });

  test(kind + ' no prior witness or copied status can grant a switch', async t => {
    const r = setup(t);
    r.seal();
    assert.equal(await r.promote(), false, 'An empty set of old calls is insufficient');
    const status = r.evidence();
    assert.equal(await candidate.promoteTransition({ ...status, active: 0, retired: 100 }), false);
    assert.equal(status.productionReady, false);
  });

  test(kind + ' unknown traffic permanently revokes ownership despite restart and settled calls', async t => {
    const r = setup(t);
    saved(await r.submit(kind, { key: ordinary() }));
    r.seal();
    r.reportUnknown();
    assert.equal(await r.promote(), false, 'Unknown legacy traffic bars promotion');
    r.restart();
    assert.equal(await r.promote(), false);
    refused(await r.submit(kind, {}), 503, false);
    assert.equal(r.pending().length, 1);
    assert.equal(r.evidence().phase, 'unknown');
    r.verify(1);
  });

  test(kind + ' uncertain ownership during installation cannot be cleared by a successful barrier', async t => {
    const r = setup(t);
    saved(await r.submit(kind, { key: ordinary() }));
    r.seal();
    const installing = r.promote();
    r.reportUnknown();
    assert.equal(await installing, false);
    assert.equal(await r.rollback(), false);
    refused(await r.submit(kind, { key: ordinary() }), 503, false);
    assert.equal(r.pending().length, 1);
    r.verify(1);
  });

  test(kind + ' a sealed call cannot overtake an older submit even with an old page open', async t => {
    const r = setup(t), next = ordinary();
    const gate = r.pauseNext('writer');
    const old = r.submit(kind, { key: ordinary() });
    await blockedAt(gate, old);
    r.seal();
    const incoming = await r.submit(kind, { key: next, oldMedia: true });
    gate.resume();
    saved(await old);
    refused(incoming, 503, false);
    const [{ ticket }] = r.pending();
    assert(await r.promote());
    refused(await r.submit(kind, { key: next, oldMedia: true }));
    assert(r.pending().some(row => row.ticket === ticket));
    r.verify(1);
  });

  test(kind + ' reopening the ledger while a call is stalled does not excuse the old writer', async t => {
    const r = setup(t);
    const gate = r.pauseNext('writer'), writer = r.submit(kind, { key: ordinary() });
    await blockedAt(gate, writer);
    r.seal();
    r.restart();
    const before = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: before });
    t.mock.timers.setTime(before + 31 * 86400 * 1000);
    const early = await r.promote();
    t.mock.timers.reset();
    gate.resume();
    const original = await writer;
    assert.equal(early, false);
    saved(original);
    assert(await r.promote());
    assert.equal(r.pending().length, 0);
    r.verify(1);
  });
}
