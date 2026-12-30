// Locked, synthetic probes around the historical and current handler fixture.
// Each delay observes a real statement or waitUntil job. No handler, query,
// commit outcome or response is rewritten here.
import assert from 'node:assert/strict';
import { fixture, kinds } from './cutover-fixture.mjs';
import { activate } from './cutover-rehearsal.mjs';
import { inspectIntakeAdmission } from '../../src/lib/quote-request/cutover-admission.ts';

const statements = {
  writer: /^INSERT INTO website_intake /,
  reader: /^SELECT website_lead_id, request_fingerprint FROM website_intake WHERE key_kind='content'/,
  claim: /^UPDATE web_conversion_handoffs_v1/,
};

export function isolatedPair(t, kind) {
  assert(kinds.includes(kind));
  const f = fixture(t, kind);
  let next;
  function pauseNext(point) {
    assert(Object.hasOwn(statements, point) && !next);
    const arrived = Promise.withResolvers(), released = Promise.withResolvers();
    next = { point, arrived, released };
    return { entered: arrived.promise, resume: released.resolve };
  }

  function binding() {
    const gate = next;
    next = undefined;
    if (!gate) return f.db;
    return { ...f.db, prepare(query) {
      const statement = f.db.prepare(query);
      if (!statements[gate.point].test(query)) return statement;
      const operation = gate.point === 'claim' ? 'run' : 'first';
      return { bind(...values) {
        const bound = statement.bind(...values);
        return { ...bound, async [operation](...columns) {
          gate.arrived.resolve();
          await gate.released.promise;
          return bound[operation](...columns);
        } };
      } };
    } };
  }

  return {
    pauseNext,
    post: (profile, { key, changes, oldMedia }) => f.send(key, changes, { profile, oldMedia, binding: binding() }),
    claim: (profile, reply) => f.consume(reply, { profile, binding: binding() }),
    async install() {
      await activate(f.db);
      return (await inspectIntakeAdmission(f.db)).status === 'verified';
    },
    verified: async () => (await inspectIntakeAdmission(f.db)).status === 'verified',
    owns(id, digest, duplicate) {
      return f.rows('website_intake').some(row => row.website_lead_id === id &&
        row.route === (kind === 'quote' ? '/api/quote-request' : '/api/lead') &&
        (digest ? row.idempotency_key === 'request_' + digest : !duplicate && row.key_kind === 'content'));
    },
    verify(n) { f.state(n); },
  };
}

// Freeze the actual sidecar write's digest until after dispatch. The original
// digest runs on the original bytes. This is the waitUntil work registered by
// the immutable handler, not a sleep or a fabricated controller lease.
export function pauseAttribution(t) {
  const arrived = Promise.withResolvers(), released = Promise.withResolvers();
  const digest = crypto.subtle.digest.bind(crypto.subtle);
  t.mock.method(crypto.subtle, 'digest', async (algorithm, data) => {
    const source = new TextDecoder().decode(data);
    if (source.includes('"capture_version"') && source.includes('"source_lead_id"')) {
      arrived.resolve();
      await released.promise;
    }
    return digest(algorithm, data);
  });
  return { entered: arrived.promise, resume: released.resolve };
}

// The unmodified 0451 path has two handlers and a storage activation. No
// external ownership proof, request tracking or pending store is implied.
export function directSwitch(t, kind) {
  const pair = isolatedPair(t, kind);
  let generation = 'old';
  return {
    ...pair,
    submit: (_kind, attempt) => pair.post(generation, attempt),
    claim: reply => pair.claim(generation, reply),
    seal() {},
    restart() {},
    reportUnknown() {},
    async rollback() { generation = 'old'; return true; },
    async promote() {
      if (!await pair.install()) return false;
      generation = 'protected';
      return true;
    },
    pending: () => [],
  };
}
