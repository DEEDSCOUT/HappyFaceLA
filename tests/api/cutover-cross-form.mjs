// Both real adapters share the same synthetic receipt store. Each locked fixture
// keeps its own challenge, dispatch recorder and attribution sidecar.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mock, test } from 'node:test';
import { fixture, granted, kinds, ordinary, refused, saved, separate } from './cutover-fixture.mjs';
import { activate } from './cutover-rehearsal.mjs';

const day = 86_400_000;
const rollback = { oldMedia: true }; // Earlier browser, still the protected receiver.

function pair(t, first) {
  const active = new AsyncLocalStorage();
  const mocks = {}, forms = {};
  for (const kind of kinds) {
    mocks[kind] = {};
    forms[kind] = fixture({
      after: fn => t.after(fn),
      mock: { method(target, name, fn) {
        assert(target === (name === 'fetch' ? globalThis : console));
        mocks[kind][name] = fn;
      } },
    }, kind);
  }
  const other = kinds.find(kind => kind !== first);
  const { db, rows } = forms[first];
  const deliveries = [];
  for (const name of ['fetch', 'info', 'warn', 'error']) {
    t.mock.method(name === 'fetch' ? globalThis : console, name, (...args) => {
      const kind = active.getStore();
      if (name === 'fetch' && args[0] === 'https://fixture.invalid/delivery') {
        deliveries.push(JSON.parse(args[1].body).website_lead_id);
      }
      return mocks[kind][name](...args);
    });
  }
  const send = kind => (key, data, options) => active.run(kind,
    () => forms[kind].send(key, data, { ...options, binding: db }));
  const claim = receipt => active.run(first, () => forms[first].consume(receipt));
  function state(n, questions = 0) {
    const receipts = rows('website_intake');
    assert.equal(receipts.length, n);
    assert.equal(deliveries.length, n);
    assert.equal(rows('website_intake_effects').length, n * 3);
    assert.equal(rows('website_intake_capacity').length, n - questions);
    assert.equal(rows('quote_requests').length, receipts.filter(r => r.route === '/api/quote-request').length);
    for (const row of receipts) {
      assert.equal(row.dispatch_state, 'accepted');
      assert.equal(deliveries.filter(id => id === row.website_lead_id).length, 1);
    }
    assert.equal(rows('website_intake_admission_v2').length, 0);
    assert.equal(db.sql.prepare('PRAGMA foreign_key_check').all().length, 0);
    return JSON.stringify(kinds.map(kind => forms[kind].snapshot()));
  }
  return { db, rows, state, claim, active, a: send(first), b: send(other), other };
}

function privateReply(reply, receipt) {
  refused(reply);
  for (const value of [receipt.data.lead_id, receipt.data.conversion_permit]) {
    if (value) assert(!JSON.stringify(reply).includes(value), 'Private receipt in review response');
  }
}

// Run a new Node process with just the two durable input tables restored in a
// clean SQLite fixture. Neither in-process state nor the original UI is reused.
async function reopen() {
  const { now, kind, key, tables } = JSON.parse(readFileSync(0, 'utf8'));
  assert(kinds.includes(kind));
  const cleanup = [];
  const f = fixture({ mock, after: fn => cleanup.push(fn) }, kind);
  try {
    mock.timers.enable({ apis: ['Date'], now });
    for (const table of ['website_intake', 'slot_audit_log']) {
      assert.equal(tables[table].length, 1);
      const values = Object.values(tables[table][0]);
      f.db.sql.prepare('INSERT INTO ' + table + ' VALUES (' + values.map(() => '?').join(',') + ')').run(...values);
    }
    await activate(f.db);
    const before = f.snapshot();
    refused(await f.send(key, granted(), rollback));
    assert(before === f.snapshot());
    assert.equal(f.rows('slot_audit_log').length, 1);
    saved(await f.send(ordinary(), {}, rollback));
    assert.equal(f.rows('website_intake').length, 2);
    process.stdout.write('reopened');
  } finally {
    for (const fn of cleanup) fn();
    mock.reset();
  }
}

if (process.argv[2] === '--reopen-rejection') {
  await reopen();
} else for (const first of kinds) {
  for (const profile of ['old', 'protected']) {
    for (const keyed of [true, false]) {
      test(first + ' ' + profile + (keyed ? ' keyed' : ' keyless') + ' receipt blocks both forms of unowned replay', async t => {
        const f = pair(t, first);
        if (profile === 'protected') await activate(f.db);
        const a = keyed ? ordinary() : undefined;
        const changes = { extra: { fbclid: 'TEST-Other' } };
        const one = await f.a(a, changes, { profile });
        saved(one);
        if (profile === 'old') await activate(f.db);
        const before = f.state(1);
        privateReply(await f.b(ordinary(), granted()), one);
        privateReply(await f.b(undefined, {}, rollback), one);
        assert.equal(f.rows('slot_audit_log').length, 1);
        if (keyed) {
          const exact = await f.a(a, changes, rollback);
          saved(exact, true);
          assert(exact.data.lead_id === one.data.lead_id);
        }
        assert(before === f.state(1));
      });
    }
  }

  test(first + ' another form cannot take ownership by colliding with the original key', async t => {
    const f = pair(t, first), key = ordinary();
    await activate(f.db);
    const one = await f.a(key, granted());
    saved(one);
    const before = f.state(1);
    refused(await f.b(key, granted()), 409, false);
    const owned = await f.a(key);
    saved(owned, true);
    assert(owned.data.lead_id === one.data.lead_id);
    assert.equal(f.rows('slot_audit_log').length, 0);
    assert(before === f.state(1));
  });

  test(first + ' explicit separation works once across forms even with identical answers', async t => {
    const f = pair(t, first), key = separate();
    await activate(f.db);
    const one = await f.a(ordinary());
    const two = await f.b(key, granted());
    saved(one);
    saved(two);
    assert(one.data.lead_id !== two.data.lead_id && two.data.conversion_permit);
    const before = f.state(2);
    const owned = await f.b(key, {}, rollback);
    saved(owned, true);
    assert(owned.data.lead_id === two.data.lead_id);
    assert(before === f.state(2));
  });

  test(first + ' pending and consumed claims cannot authorize a second form after UI rollback', async t => {
    const f = pair(t, first);
    await activate(f.db);
    const one = await f.a(ordinary(), granted());
    saved(one);
    assert(one.data.conversion_permit);
    const pending = f.state(1);
    privateReply(await f.b(ordinary(), granted(), rollback), one);
    assert(pending === f.state(1));
    assert(await f.claim(one));
    const claimed = f.state(1);
    privateReply(await f.b('custom_' + ordinary(), granted(), rollback), one);
    assert.equal(await f.claim(one), false);
    assert.equal(f.rows('slot_audit_log').length, 2);
    assert(claimed === f.state(1));
  });

  for (const patch of [{ zip: '90002' }, { venueName: 'Synthetic Pavilion' }]) {
    test(first + ' ' + Object.keys(patch)[0] + ' alone stays private until explicitly separate', async t => {
      const f = pair(t, first), rejected = ordinary(), fresh = separate();
      await activate(f.db);
      const one = await f.a(ordinary());
      saved(one);
      const before = f.state(1);
      privateReply(await f.b(rejected, patch), one);
      assert(before === f.state(1));
      const two = await f.b(fresh, patch);
      saved(two);
      assert(two.data.lead_id !== one.data.lead_id);
      const after = f.state(2);
      const owned = await f.b(fresh, patch, rollback);
      saved(owned, true);
      assert(owned.data.lead_id === two.data.lead_id);
      privateReply(await f.b(rejected, patch), one);
      assert(after === f.state(2));
    });
  }

  test(first + ' simultaneous protected forms serialize with this form committing first', async t => {
    const f = pair(t, first);
    await activate(f.db);
    const batch = f.db.batch.bind(f.db);
    const waiting = new Map();
    // Hold both complete batches before either can write. Execute their real
    // SQLite transactions in the chosen order, as a single writer would.
    f.db.batch = steps => new Promise((resolve, reject) => {
      waiting.set(f.active.getStore(), { steps, resolve, reject });
      if (waiting.size === 2) {
        const run = kind => {
          const item = waiting.get(kind);
          return batch(item.steps).then(item.resolve, item.reject);
        };
        run(first).then(() => run(f.other));
      }
    });
    const [one, two] = await Promise.all([f.a(ordinary()), f.b(ordinary(), granted())]);
    saved(one);
    privateReply(two, one);
    assert.equal(waiting.size, 2);
    assert.equal(f.rows('slot_audit_log').length, 1);
    f.state(1);
  });

  for (const target of kinds) test(first + ' to ' + target + ' rejected key survives the day boundary and a clean process', async t => {
    const f = pair(t, first), key = ordinary(), now = Date.now();
    const retry = target === first ? f.a : f.b;
    t.mock.timers.enable({ apis: ['Date'], now });
    await activate(f.db);
    const one = await f.a(ordinary());
    saved(one);
    const before = f.state(1);
    t.mock.timers.setTime(now + day);
    privateReply(await retry(key), one);
    t.mock.timers.setTime(now + day + 1);
    privateReply(await retry(key, {}, rollback), one);
    assert(before === f.state(1));
    const tables = { website_intake: f.rows('website_intake'), slot_audit_log: f.rows('slot_audit_log') };
    assert.equal(tables.slot_audit_log.length, 1);
    const result = execFileSync(process.execPath, ['--experimental-strip-types', import.meta.filename, '--reopen-rejection'], {
      input: JSON.stringify({ kind: target, now: now + 3 * day, key, tables }),
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8',
    });
    assert.equal(result, 'reopened');
    saved(await retry(ordinary()));
    f.state(2);
  });

  test(first + ' distinct notes, children, date, offer and unrelated email each create their own receipt', async t => {
    const f = pair(t, first);
    await activate(f.db);
    const one = await f.a(ordinary());
    saved(one);
    for (const change of [{ specialRequests: 'A new request' }, { children: 23 },
      { eventDate: '2099-03-17' }, { selectedPackage: 'A different package' }, { email: 'other@example.test' }]) {
      saved(await f.b(ordinary(), change));
    }
    assert.equal(f.rows('slot_audit_log').length, 0);
    f.state(6);
  });

  test(first + ' redaction does not erase a different child count or another customer', async t => {
    const f = pair(t, first);
    await activate(f.db);
    saved(await f.a(ordinary(), { specialRequests: '[redacted]' }));
    saved(await f.b(ordinary(), { children: 23 }));
    saved(await f.b(ordinary(), { email: 'other@example.test' }));
    f.state(3);
  });

  test(first + ' the same offer on another valid source page is still one inquiry', async t => {
    const f = pair(t, first);
    await activate(f.db);
    const one = await f.a(ordinary());
    saved(one);
    const before = f.state(1);
    const page = first === 'quote'
      ? { source_page: '/hire-face-painter-los-angeles/', quotePolicy: undefined, coverageChoices: undefined, coverageChoice: 'recommended' }
      : { source_page: '/pricing/' };
    privateReply(await f.a(ordinary(), page), one);
    assert(before === f.state(1));
  });

  if (first === 'quote') test('general questions stay distinct from quotes and each other without conversion', async t => {
    const f = pair(t, first);
    await activate(f.db);
    saved(await f.a(ordinary()));
    const general = { inquiryType: 'general', coverageChoice: undefined, ...granted() };
    const one = await f.b(ordinary(), general);
    const two = await f.b(ordinary(), { ...general, specialRequests: 'Different general question' });
    for (const result of [one, two]) {
      saved(result);
      assert(!result.data.conversion_permit && !result.data.conversion_eligible);
    }
    const before = f.state(3, 2);
    privateReply(await f.b(ordinary(), general), one);
    assert.equal(f.rows('web_conversion_handoffs_v1').length, 0);
    assert(before === f.state(3, 2));
  });
}
