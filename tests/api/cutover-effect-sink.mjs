// Disposable local replicas only. No provider binding, network or real recipient.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gmailDraft, legacyRow, rawAppend } from '../fixtures/v2/receiver.mjs';
import { activate } from './cutover-rehearsal.mjs';

export const effects = ['owner', 'sheet', 'crm'];
const addresses = { owner: 'owner@example.invalid', sheet: 'synthetic-inquiries', crm: 'synthetic-contacts' };
const kinds = { owner: 'gmail', sheet: 'sheet', crm: 'crm' };

// A synthetic CRM record, with no callback capabilities, raw request, click
// identifiers or measurement grants. This does not model a live CRM contract.
function project(effect, payload) {
  if (effect === 'owner') return { to: addresses.owner, ...gmailDraft(payload, 'fallback@example.invalid') };
  if (effect === 'sheet') return rawAppend(legacyRow(payload), payload);
  assert.equal(effect, 'crm');
  const { owner_summary_html, ...fields } = payload;
  return fields;
}

// Run the genuine receiver against the same schema as cutover-fixture. Keep a
// file-backed copy so a fresh connection must recover the effects after a fault.
function receiver(path) {
  const sql = new DatabaseSync(path);
  sql.exec('PRAGMA foreign_keys=ON');
  function prepare(query, args = []) {
    const stmt = sql.prepare(query);
    return {
      bind: (...values) => prepare(query, values),
      async first(column) {
        const row = stmt.get(...args);
        return (column ? row?.[column] : row) ?? null;
      },
      async run() {
        return { success: true, results: [], meta: stmt.run(...args) };
      },
      async all() {
        const results = stmt.all(...args);
        return { success: true, results, meta: sql.prepare('SELECT changes() AS changes').get() };
      },
    };
  }
  return {
    sql, prepare,
    async batch(items) {
      sql.exec('BEGIN');
      try {
        const results = [];
        for (const item of items) results.push(await item.all());
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

export async function replica(t, fixture) {
  await activate(fixture.db);
  const root = mkdtempSync(join(tmpdir(), 'hfla-operator-'));
  const intake = join(root, 'intake.sqlite');
  const destination = join(root, 'destinations.sqlite');
  let db;
  t.after(() => {
    db?.sql.close();
    rmSync(root, { recursive: true, force: true });
  });
  fixture.db.sql.prepare('VACUUM INTO ?').run(intake);
  function reopen() {
    db?.sql.close();
    db = receiver(intake);
    return db;
  }
  reopen();

  // Each read closes its own read-only connection. The writer's return value
  // and the intake ledger cannot supply proof of what the destination kept.
  function access(readOnly, perform) {
    const connection = new DatabaseSync(destination, { readOnly });
    try { return perform(connection); } finally { connection.close(); }
  }
  access(false, sql => sql.exec(
    'CREATE TABLE journal (key TEXT NOT NULL, attempt INTEGER NOT NULL, kind TEXT NOT NULL, ' +
    'address TEXT NOT NULL, reference TEXT UNIQUE NOT NULL, record TEXT, PRIMARY KEY(key,attempt)) STRICT;' +
    'CREATE UNIQUE INDEX once_per_destination ON journal(key) WHERE record IS NOT NULL'
  ));

  // A NULL record is an explicit terminal rejection, never a failed lookup.
  // It occupies the same unique slot as a delivery. Every subsequent attempt
  // must also prove its immediate predecessor permanently closed without a row.
  function commit(key, attempt, record) {
    const effect = key.split('/')[1];
    const json = record === null ? null : JSON.stringify(record);
    return access(false, sql => sql.prepare(
      'INSERT INTO journal SELECT ?,?,?,?,?,? WHERE ?=0 OR EXISTS ' +
      '(SELECT 1 FROM journal WHERE key=? AND attempt=? AND record IS NULL) ' +
      'ON CONFLICT(key,attempt) DO NOTHING'
    ).run(key, attempt, kinds[effect], addresses[effect], randomUUID(), json, attempt, key, attempt - 1).changes);
  }
  function read(key, attempt) {
    const row = access(true, sql => sql.prepare(
      'SELECT * FROM journal WHERE key=? AND attempt=?'
    ).get(key, attempt));
    if (!row) return { status: 'unknown' };
    const { record, ...identity } = row;
    const result = record === null ? { status: 'terminal-absence' } : { status: 'present', record: JSON.parse(record) };
    return { ...identity, ...result, observedAt: new Date().toISOString() };
  }
  const deliveries = () => access(true, sql => sql.prepare(
    'SELECT * FROM journal WHERE record IS NOT NULL ORDER BY key'
  ).all()).map(row => ({ ...row, record: JSON.parse(row.record) }));
  const calls = [];
  function write(key, attempt, payload) {
    const effect = key.split('/')[1];
    assert.equal(key, payload.website_lead_id + '/' + effect);
    return commit(key, attempt, project(effect, payload));
  }
  function adapter(effect) {
    return {
      kind: kinds[effect], address: addresses[effect],
      project: payload => project(effect, payload),
      read: async (key, attempt) => read(key, attempt),
      async sendIdempotent({ idempotencyKey, attempt, payload }) {
        calls.push({ idempotencyKey, attempt });
        return write(idempotencyKey, attempt, payload) === 1;
      },
    };
  }
  return { get db() { return db; }, reopen, deliveries, calls, adapter, write, read,
    closeAttempt: (key, attempt) => commit(key, attempt, null) };
}
