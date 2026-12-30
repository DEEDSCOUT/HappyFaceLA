// Exercise both genuine receiver versions against the same disposable SQLite.
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixture, granted, kinds, ordinary, refused, saved, separate } from './cutover-fixture.mjs';

const earlier = { profile: 'old' };
const alias = { extra: { fbclid: 'TEST-Other' } };
const unchanged = (f, before) => assert(f.state(1) === before, 'Changed operational state');

for (const kind of kinds) {
  test(kind + ' clean protected first request, exact ownership and changed answers', async t => {
    const f = fixture(t, kind), a = ordinary();
    const first = await f.send(a);
    saved(first);
    const before = f.state(1);
    const owned = await f.send(a, granted(), { oldMedia: true });
    saved(owned, true);
    assert(owned.data.lead_id === first.data.lead_id);
    refused(await f.send(a, { children: 23 }), 409, false);
    unchanged(f, before);
    const other = await f.send(ordinary(), { children: 23 });
    saved(other);
    assert(other.data.lead_id !== first.data.lead_id);
    f.state(2);
  });

  test(kind + ' legacy unknown attribution omitted on another tab cannot produce a fresh lead', async t => {
    const f = fixture(t, kind), a = ordinary(), b = ordinary();
    const first = await f.send(a, alias, earlier);
    saved(first);
    const before = f.state(1);
    const owned = await f.send(a, alias);
    saved(owned, true);
    assert(owned.data.lead_id === first.data.lead_id);
    // A broad match never establishes ownership for a changed old envelope.
    refused(await f.send(a, { children: 23 }), 409, false);
    refused(await f.send(b, {}, { oldMedia: true }));
    refused(await f.send(b, granted()));
    assert.equal(f.rows('slot_audit_log').length, 1);
    unchanged(f, before);
  });

  test(kind + ' earlier custom key and changed marketing envelope do not confer ownership', async t => {
    const f = fixture(t, kind);
    const first = await f.send('custom_' + ordinary(), { ...alias, utm_source: 'Fixture' }, earlier);
    saved(first);
    const before = f.state(1);
    const response = await f.send('custom_' + ordinary(), { utm_medium: 'other' });
    refused(response);
    assert(!JSON.stringify(response).includes(first.data.lead_id));
    unchanged(f, before);
  });

  test(kind + ' unowned JSON replay of an old keyless receipt reveals no ID', async t => {
    const f = fixture(t, kind);
    const first = await f.send(undefined, {}, earlier);
    saved(first);
    const before = f.state(1);
    const replay = await f.send(undefined);
    refused(replay);
    assert(!JSON.stringify(replay).includes(first.data.lead_id));
    refused(await f.send(ordinary(), {}, { oldMedia: true }));
    unchanged(f, before);
  });

  test(kind + ' old native browser receipt is replayable as static HTML only', async t => {
    const f = fixture(t, kind);
    const initial = await f.send(undefined, {}, { ...earlier, native: true });
    assert.equal(initial.status, 200);
    const before = f.state(1);
    const retry = await f.send(undefined, {}, { native: true });
    assert.equal(retry.status, 200);
    for (const html of [initial.html, retry.html]) {
      assert.match(html, /Request received/);
      for (const value of ['fixture@example.test', f.rows('website_intake')[0].website_lead_id]) {
        assert(!html.includes(value));
      }
    }
    unchanged(f, before);
  });

  test(kind + ' unrelated historical inquiry and the same event on a different date both survive', async t => {
    const f = fixture(t, kind);
    saved(await f.send(ordinary(), alias, earlier));
    saved(await f.send(ordinary(), { eventDate: '2099-03-17' }));
    saved(await f.send(ordinary(), { email: 'unrelated@example.test' }));
    f.state(3);
  });

  test(kind + ' consumed proof and confirmed effects survive both review and explicit separation', async t => {
    const f = fixture(t, kind), a = ordinary(), b = ordinary(), c = separate();
    const first = await f.send(a, granted());
    saved(first);
    assert(await f.consume(first));
    const id = first.data.lead_id;
    const changed = f.db.sql.prepare("UPDATE website_intake_effects SET state='confirmed',version=1," +
      "evidence_ref='proof_'||effect WHERE website_lead_id=?").run(id);
    assert.equal(changed.changes, 3);
    assert.equal(f.rows('website_intake_evidence').length, 3);
    const before = f.state(1);
    const proof = JSON.stringify(f.rows('web_conversion_handoffs_v1'));
    const replay = await f.send(a);
    saved(replay, true);
    assert(replay.data.delivery_verified && replay.data.lead_id === id);
    refused(await f.send(b));
    assert.equal(await f.consume(first), false);
    unchanged(f, before);
    const fresh = await f.send(c);
    saved(fresh);
    assert(fresh.data.lead_id !== id);
    const freshReplay = await f.send(c, granted());
    saved(freshReplay, true);
    assert(freshReplay.data.lead_id === fresh.data.lead_id);
    refused(await f.send(b, granted()));
    assert.equal(f.rows('website_intake_evidence').length, 3);
    assert(proof === JSON.stringify(f.rows('web_conversion_handoffs_v1')));
    f.state(2);
  });

  test(kind + ' exact same-key legacy retry preserves the original acknowledgement after a reply is lost', async t => {
    const f = fixture(t, kind), key = ordinary();
    const first = await f.send(key, {}, earlier);
    saved(first);
    const before = f.state(1);
    const retry = await f.send(key, granted());
    saved(retry, true);
    assert(first.data.lead_id === retry.data.lead_id);
    unchanged(f, before);
  });

  test(kind + ' exact separate key cannot become another customer receipt after content changes', async t => {
    const f = fixture(t, kind), key = separate();
    saved(await f.send(ordinary(), alias, earlier));
    const second = await f.send(key);
    saved(second);
    const before = f.state(2);
    refused(await f.send(key, { specialRequests: 'Changed answer' }), 409, false);
    const again = await f.send(key);
    saved(again, true);
    assert(second.data.lead_id === again.data.lead_id);
    assert(before === f.state(2));
  });

  test(kind + ' pre-cutover receipts outside the existing one-day window do not block a new inquiry', async t => {
    const f = fixture(t, kind), a = ordinary();
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now: now - 25 * 3600 * 1000 });
    saved(await f.send(a, {}, earlier));
    t.mock.timers.setTime(now);
    saved(await f.send(ordinary()));
    saved(await f.send(a), true);
    f.state(2);
  });

  test(kind + ' unconfigured receiver still accepts unseen keys after a consumed proof', async t => {
    const f = fixture(t, kind), neutral = { profile: 'neutral', oldMedia: true };
    const first = await f.send(ordinary(), granted(), neutral);
    saved(first);
    assert(await f.consume(first, neutral));
    const fresh = await f.send(ordinary(), {}, neutral);
    saved(fresh);
    assert(fresh.data.lead_id !== first.data.lead_id);
    f.state(2);
  });
}
