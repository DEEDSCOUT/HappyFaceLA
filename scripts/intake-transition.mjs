// Isolated Node/SQLite exercise only. The controller creates its own fresh
// pair. It cannot adopt an existing handler, binding, database or deployment.
// Only that pair has a single entry point from birth. The raw counterexamples
// remain release blockers for any generation outside this boundary.
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isolatedPair } from '../tests/api/transition-router.mjs';

const authorities = new WeakMap();
export async function promoteTransition(controller) {
  return authorities.get(controller)?.() ?? false;
}

const schema = [
  'PRAGMA synchronous=FULL',
  'CREATE TABLE gate(reference TEXT PRIMARY KEY, kind TEXT NOT NULL, phase TEXT NOT NULL, through INTEGER) STRICT',
  'CREATE TABLE calls(seq INTEGER PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, generation TEXT NOT NULL,' +
    ' operation TEXT NOT NULL, keyDigest TEXT, fields TEXT, reason TEXT NOT NULL) STRICT',
].join(';');

function pathFor(reference) {
  if (typeof reference !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(reference)) {
    throw Error('Invalid local ledger reference');
  }
  return join(tmpdir(), 'intake-transition-' + reference, 'private.sqlite');
}

function reopen(reference, readOnly) {
  const file = pathFor(reference);
  if (!lstatSync(dirname(file)).isDirectory() || !lstatSync(file).isFile()) throw Error('Missing private ledger');
  const db = new DatabaseSync(file, { readOnly });
  try {
    if (db.prepare('SELECT reference FROM gate').get()?.reference !== reference) throw Error('Different ledger');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// A private reviewer may inspect one immutable snapshot. Reading never
// consumes the copy or grants permission to replay, send, or issue a claim.
function review(connection) {
  return {
    pending() {
      return connection().prepare('SELECT ticket, kind, reason FROM calls CROSS JOIN gate ' +
        'WHERE fields IS NOT NULL ORDER BY seq').all();
    },
    async recover(ticket, inspect) {
      const row = connection().prepare('SELECT ticket, kind, keyDigest, fields, reason FROM calls CROSS JOIN gate ' +
        'WHERE ticket=? AND fields IS NOT NULL').get(ticket);
      if (!row) throw Error('Unknown pending ticket');
      const { fields, ...entry } = row;
      return inspect({ ...entry, changes: JSON.parse(fields) });
    },
  };
}

// A new process cannot recreate ownership from a file or a saved report.
export function openRecovery(reference) {
  const db = reopen(reference, true);
  return Object.freeze({ ...review(() => db), close: () => db.close() });
}

function refuse(status) {
  return { status, data: {
    ok: false, received: false, persisted: false, conversion_eligible: false,
    ownerNotificationQueued: false, ownerNotificationSent: false, sheetWritten: false, crmPosted: false,
    error: status === 409 ? 'check_request' : 'not_received',
  } };
}

// Accept only synthetic fixture variations. Preserve the complete operational
// scenario, including defaults, independently of future changes to the fixture.
// Challenge and marketing inputs never enter the private SQLite copy.
function scenario(kind, attempt) {
  const { key, changes = {}, oldMedia = false } = attempt;
  if (key !== undefined && (typeof key !== 'string' || !/^qrq_[0-9a-f-]{36}$/.test(key))) return;
  if (!changes || typeof changes !== 'object' || Array.isArray(changes) ||
      Object.keys(changes).some(k => !['children', 'specialRequests', 'eventDate', 'wave4'].includes(k))) return;
  const { children = 24, specialRequests = 'Local test only', eventDate = '2099-03-16', wave4 } = changes;
  if (!Number.isInteger(children) || children < 1 || children > 500 ||
      typeof eventDate !== 'string' || !/^2099-\d\d-\d\d$/.test(eventDate) ||
      typeof specialRequests !== 'string' ||
      !/^(Local test only|Synthetic [a-zA-Z ]{1,80})$/.test(specialRequests)) return;

  const fields = {
    intakeVersion: '2', inquiryType: 'quote', firstName: 'Synthetic', lastName: 'Fixture',
    email: 'fixture@example.test', phone: '', preferredContactMethod: 'email', consent: true,
    eventType: 'birthday-party', eventDate, startTime: '15:00', endTime: '16:30', timeUnsure: false,
    locationMode: 'zip_only', city: 'TestCity', street: '', state: '', zip: '90001', venueName: '',
    children, countMode: 'exact', allServices: 'yes', staffingModel: 'multi_skill',
    services: ['face-painting'], gallerySlugs: [], specialRequests,
    ...(kind === 'quote'
      ? { source_page: '/plan-my-party/', quotePolicy: 'capacity-v2.1', coverageChoices: ['recommended', 'limited'] }
      : { source_page: '/contact/', coverageChoice: 'recommended' }),
  };
  return {
    keyDigest: key ? createHash('sha256').update(key).digest('hex') : null,
    fields: JSON.stringify(fields),
    packet: { key, changes: wave4 ? { ...fields, wave4 } : fields, oldMedia: oldMedia === true },
  };
}

export function createTransition(t, kind) {
  const pair = isolatedPair(t, kind);
  const reference = randomUUID(), file = pathFor(reference);
  mkdirSync(dirname(file), { mode: 0o700 });
  let db = new DatabaseSync(file);
  db.exec(schema);
  db.prepare("INSERT INTO gate VALUES(?,?,'legacy',NULL)").run(reference, kind);

  // Both the private running object and the independent ledger must witness
  // each admission and retirement. No count, clock, caller flag or copied
  // SQLite state can reconstruct this ownership after the process disappears.
  const witnesses = new Map();
  let phase = 'legacy', busy = false;
  function reportUnknown() {
    phase = 'unknown';
    db.prepare("UPDATE gate SET phase='unknown' WHERE reference=?").run(reference);
  }

  // A single synchronous SQLite statement selects the route and commits
  // the snapshot before the first await or before returning a pending reply.
  function enter(operation, keyDigest = null, fields = null) {
    const ticket = randomUUID();
    const row = db.prepare('INSERT INTO calls(ticket,generation,operation,keyDigest,fields,reason) ' +
      "SELECT ?, CASE phase WHEN 'legacy' THEN 'old' WHEN 'draining' THEN 'held' " +
      "WHEN 'unknown' THEN 'held' ELSE 'protected' END, ?,?,?, " +
      "CASE WHEN phase IN ('draining','unknown') THEN phase ELSE 'active' END " +
      'FROM gate WHERE reference=? AND kind=? AND phase=? RETURNING seq,generation,ticket')
      .get(ticket, operation, keyDigest, fields, reference, kind, phase);
    if (!row) throw Error('No valid entry boundary');
    if (row.generation === 'old') witnesses.set(row.seq, { ticket, operation, retired: false });
    return row;
  }

  function retire(row, reason) {
    const result = db.prepare("UPDATE calls SET reason=?, fields=CASE WHEN ?='saved' THEN NULL ELSE fields END " +
      "WHERE seq=? AND ticket=? AND generation=? AND reason='active'")
      .run(reason, reason, row.seq, row.ticket, row.generation);
    if (result.changes !== 1) throw Error('Retirement was not witnessed');
    if (row.generation === 'old') witnesses.get(row.seq).retired = true;
  }

  function seal() {
    if (phase !== 'legacy') return false;
    const sealed = db.prepare("UPDATE gate SET phase='draining', through=(SELECT max(seq) FROM calls) " +
      "WHERE reference=? AND phase='legacy' RETURNING through").get(reference);
    if (!sealed) { reportUnknown(); return false; }
    phase = 'draining';
    return true;
  }

  function complete() {
    const gate = db.prepare('SELECT phase,through FROM gate WHERE reference=? AND kind=?').get(reference, kind);
    if (gate?.phase !== phase || !gate.through || gate.through !== witnesses.size) return false;
    const calls = db.prepare("SELECT * FROM calls WHERE generation='old' ORDER BY seq").all();
    return calls.length === gate.through && calls.every((row, index) => {
      const witness = witnesses.get(index + 1);
      return row.seq === index + 1 && witness?.ticket === row.ticket && witness.operation === row.operation &&
        witness.retired && row.reason !== 'active';
    });
  }

  async function change(next) {
    const required = next === 'protected' ? 'draining' : 'protected';
    if (busy || phase !== required || !complete()) return false;
    busy = true;
    try {
      // The barrier is necessary on this fixture and never substitutes for
      // handler retirement. Recheck ownership after every asynchronous step.
      const verified = next === 'protected' ? await pair.install() : await pair.verified();
      if (!verified || phase !== required || !complete()) { reportUnknown(); return false; }
      const updated = db.prepare('UPDATE gate SET phase=? WHERE reference=? AND phase=?').run(next, reference, phase);
      if (updated.changes !== 1) { reportUnknown(); return false; }
      phase = next;
      return true;
    } catch {
      reportUnknown();
      return false;
    } finally {
      busy = false;
    }
  }

  async function submit(route, attempt) {
    const request = route === kind && attempt && scenario(route, structuredClone(attempt));
    if (!request) return refuse(400);
    const row = enter('submit', request.keyDigest, request.fields);
    if (row.generation === 'held') return refuse(503);
    try {
      // post resolves only after the actual waitUntil work and response
      // have completed. Browser age can select media but never a receiver.
      const reply = await pair.post(row.generation, request.packet);
      const data = reply.data;
      if (phase === 'unknown' || reply.status !== 200) {
        retire(row, 'review');
        return refuse(phase === 'unknown' ? 503 : reply.status);
      }
      // An old fallback SELECT can succeed without writing anything. Content
      // is never ownership evidence for returning another caller's receipt.
      if (!data?.ok || !data.received || !data.persisted || !data.lead_id ||
          data.lead_id !== data.leadId || data.lead_id !== data.website_lead_id ||
          typeof data.duplicate !== 'boolean' || !pair.owns(data.lead_id, request.keyDigest, data.duplicate)) {
        retire(row, 'unowned');
        return refuse(409);
      }
      retire(row, 'saved');
      return reply;
    } catch {
      // The handler or a background job may still be running. Never invent
      // a retirement, disclose an uncertain reply, or replay the snapshot.
      reportUnknown();
      return refuse(503);
    }
  }

  async function claim(reply) {
    if (phase === 'draining' || phase === 'unknown') return false;
    const row = enter('claim');
    try {
      const accepted = await pair.claim(row.generation, reply);
      retire(row, 'settled');
      return phase !== 'unknown' && accepted;
    } catch {
      reportUnknown();
      return false;
    }
  }

  const controller = Object.freeze({
    reference, submit, seal, reportUnknown, claim, ...review(() => db),
    promote() { return promoteTransition(this); },
    rollback: () => change('rollback'),
    pauseNext: pair.pauseNext,
    verify: pair.verify,
    // Reopen only the local ledger. The same owner still holds the in-memory
    // handler pair and witnesses. Cold recovery is read-only via openRecovery.
    restart() {
      db.close();
      db = reopen(reference, false);
      const gate = db.prepare('SELECT kind,phase FROM gate').get();
      if (gate.kind !== kind || gate.phase !== phase) reportUnknown();
    },
    evidence() {
      return {
        scope: 'isolated-fixture', kind, phase, productionReady: false,
        admitted: witnesses.size, retired: [...witnesses.values()].filter(entry => entry.retired).length,
        through: db.prepare('SELECT through FROM gate').get().through,
        localReady: (phase === 'protected' || phase === 'rollback') && complete(),
      };
    },
  });
  authorities.set(controller, () => change('protected'));
  t.after(() => {
    authorities.delete(controller);
    db.close();
    unlinkSync(file);
    rmdirSync(dirname(file));
  });
  return controller;
}
