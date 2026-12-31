// This test helper accepts only the repository fixture's in-memory SQLite
// connection. The two definitions are installed in one local D1-style batch.
// No deployment binding, file-backed store, migration command or schema loader.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { inspectIntakeAdmission } from '../../src/lib/quote-request/cutover-admission.ts';

export async function activate(db) {
  assert(db.sql instanceof DatabaseSync);
  assert(db.sql.prepare('PRAGMA database_list').all().every(row => row.file === ''));
  assert.equal((await inspectIntakeAdmission(db)).status, 'absent');
  const table = 'CREATE TABLE website_intake_admission_v2 (writer TEXT PRIMARY KEY NOT NULL) STRICT';
  const trigger = "CREATE TRIGGER website_intake_require_admission_v2 BEFORE INSERT ON website_intake " +
    "WHEN json_extract(NEW.canonical_payload_json,'$.intakeV2.version')='2' AND NOT EXISTS " +
    "(SELECT 1 FROM website_intake_admission_v2 WHERE writer=NEW.website_lead_id) " +
    "BEGIN SELECT RAISE(IGNORE); END";
  const results = await db.batch([db.prepare(table), db.prepare(trigger)]);
  assert(results.length === 2 && results.every(result => result.success));
  assert.equal((await inspectIntakeAdmission(db)).status, 'verified');
}
