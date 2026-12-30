import assert from 'node:assert/strict';
import test from 'node:test';
import { current, denied, endpoints, message, ordinary, previous, setup, visit } from './protected-fixture.mjs';

function separate() {
  const key = ordinary();
  const next = key.slice(0, 18) + '8' + key.slice(19, 23) + '8' + key.slice(24);
  assert.match(next, /^qrq_[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
  return next;
}
const shape = {
  ordinary, custom: () => 'custom_' + crypto.randomUUID(), keyless: () => undefined,
  fallback: () => ordinary().replaceAll('-', ''), uppercase: () => ordinary().toUpperCase(),
};
function received(row) {
  assert.equal(row.status, 200);
  assert.ok(row.lead_id && row.ok && row.received && row.persisted && !row.duplicate && row.ownerNotificationQueued);
}
function refused(row) {
  assert.equal(row.status, 409);
  assert.equal(row.error, 'check_request');
  assert.match(row.message, /original tab|contact us/i);
  for (const key of ['ok', 'received', 'persisted', 'conversion_eligible', 'ownerNotificationQueued',
    'ownerNotificationSent', 'sheetWritten', 'crmPosted']) assert.equal(row[key], false, key);
  for (const key of ['leadId', 'lead_id', 'website_lead_id', 'duplicate', 'conversion_permit']) {
    assert.equal(Object.hasOwn(row, key), false, key);
  }
}
function unchanged(f, before, ...secrets) {
  assert.ok(JSON.stringify(f.verified()) === JSON.stringify(before), 'Unexpected operational write');
  const audit = f.db.sql.prepare('SELECT * FROM slot_audit_log').all();
  const text = JSON.stringify([audit, f.logs]);
  for (const value of ['fixture@example.test', '3105550124', 'WestLAPark', 'TEST-Paid', message, ...secrets]) {
    if (value) assert.ok(!text.includes(value), 'Private value found in retry diagnostics');
  }
}

for (const route of endpoints) {
  for (const [first, last] of [
    ['ordinary', 'ordinary'], ['ordinary', 'custom'], ['ordinary', 'keyless'],
    ['custom', 'ordinary'], ['custom', 'custom'], ['custom', 'keyless'],
    ['keyless', 'ordinary'], ['keyless', 'custom'], ['keyless', 'keyless'],
    ['fallback', 'custom'], ['custom', 'fallback'], ['ordinary', 'uppercase'],
  ]) {
    test(route + ' lost reply, ' + first + ' to ' + last + ' has no ownership or second delivery', async t => {
      const f = setup(t, route);
      const a = shape[first](), b = shape[last]();
      const receipt = await f.send(a, { wave4: visit() });
      received(receipt);
      const before = f.verified();
      const retry = await f.send(b, { wave4: visit(denied) }, { type: previous });
      refused(retry);
      assert.ok(!JSON.stringify(retry).includes(receipt.lead_id));
      unchanged(f, before, a, b, receipt.lead_id, receipt.conversion_permit);
      refused(await f.send(b, { wave4: visit() }));
      unchanged(f, before, a, b);
    });
  }

  for (const [kind, generate] of Object.entries(shape)) {
    if (kind === 'keyless') continue;
    test(route + ' exact owned replay for ' + kind + ' survives consent and attribution drift', async t => {
      const f = setup(t, route);
      const key = generate();
      const receipt = await f.send(key, { wave4: visit() });
      received(receipt);
      const before = f.verified();
      const retry = await f.send(key, { wave4: visit(denied), extra: { utm_source: { fbclid: 'TEST-Other' } } },
        { type: previous });
      assert.equal(retry.status, 200);
      assert.ok(retry.duplicate && retry.lead_id === receipt.lead_id);
      assert.ok(!retry.conversion_eligible && !retry.conversion_permit);
      const changed = await f.send(key, { children: 21 });
      assert.equal(changed.status, 409);
      assert.ok(!changed.lead_id && !changed.duplicate && !changed.persisted);
      unchanged(f, before, key, receipt.lead_id);
    });
  }

  for (const kind of ['ordinary', 'custom', 'keyless']) {
    test(route + ' ' + kind + ' retry cannot race a consumed grant into another receipt', async t => {
      const f = setup(t, route);
      const receipt = await f.send(ordinary(), { wave4: visit() });
      received(receipt);
      assert.ok((await f.redeem(receipt)).accepted);
      const before = f.verified();
      const key = shape[kind]();
      refused(await f.send(key, { wave4: visit(denied) }));
      unchanged(f, before, key, receipt.lead_id);
    });
    test(route + ' pre-switch ' + kind + ' receipt also blocks a fresh protected key', async t => {
      const f = setup(t, route);
      const receipt = await f.send(shape[kind](), { wave4: visit(denied) }, { type: previous, protectedMode: false });
      received(receipt);
      const before = f.verified();
      const next = ordinary();
      refused(await f.send(next, { wave4: visit() }, { type: current }));
      unchanged(f, before, next, receipt.lead_id);
    });
    test(route + ' after ' + kind + ', explicit UUIDv8 is an independent inquiry with its own replay', async t => {
      const f = setup(t, route);
      const first = await f.send(shape[kind](), { wave4: visit(denied) });
      received(first);
      const key = separate();
      const second = await f.send(key, { wave4: visit() });
      received(second);
      assert.ok(second.lead_id !== first.lead_id && second.conversion_permit);
      const retry = await f.send(key, { wave4: visit(denied) });
      assert.ok(retry.duplicate && retry.lead_id === second.lead_id && !retry.conversion_permit);
      const state = f.verified(2);
      assert.equal(state.permits.length, 1);
      assert.equal(state.capture.length, 1);
    });
  }

  test(route + ' simultaneous custom and ordinary submissions deliver once across opposing choices', async t => {
    const f = setup(t, route);
    const results = await Promise.all([
      f.send(ordinary(), { wave4: visit() }), f.send(shape.custom(), { wave4: visit(denied) }),
    ]);
    assert.equal(results.filter(r => r.status === 200).length, 1);
    refused(results.find(r => r.status !== 200));
    f.verified();
  });

  test(route + ' simultaneous unrelated custom keys cannot commit the same inquiry twice', async t => {
    const f = setup(t, route);
    const results = await Promise.all([
      f.send(shape.custom(), { wave4: visit() }), f.send(shape.custom(), { wave4: visit(denied) }),
    ]);
    assert.equal(results.filter(r => r.status === 200).length, 1);
    refused(results.find(r => r.status !== 200));
    f.verified();
  });

  test(route + ' a changed inquiry can use an unrelated ordinary key', async t => {
    const f = setup(t, route);
    const first = await f.send(ordinary(), { wave4: visit(denied) });
    received(first);
    const second = await f.send(ordinary(), { children: 31 });
    received(second);
    assert.ok(first.lead_id !== second.lead_id);
    assert.equal(f.state().receipts.length, 2);
    assert.equal(f.owners.length, 2);
    assert.equal(f.owners[1].participating_children, 31);
  });

  test(route + ' native keyless replay retains one delivery and never reveals a receipt', async t => {
    const f = setup(t, route);
    const patch = { quotePolicy: undefined, coverageChoices: undefined, coverageChoice: undefined };
    for (let i = 0; i < 2; i++) {
      const row = await f.send(undefined, patch, { native: true });
      assert.equal(row.status, 200);
      const before = f.verified(1, null);
      assert.ok(!row.html.includes(before.receipts[0].website_lead_id));
      assert.ok(!row.html.includes('fixture@example.test'));
      assert.equal(before.permits.length + before.capture.length, 0);
    }
  });
}
