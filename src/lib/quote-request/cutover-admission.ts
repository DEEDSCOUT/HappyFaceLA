import type { D1Database, D1PreparedStatement, D1Result, D1Value } from '../booking/availability-types.ts';
import type { CanonicalPlanMyPartyLead } from './canonical-lead.ts';

// A secondary comparison can only block a write. No receipt ID is returned
// from the comparison, and no contact index or secondary digest is persisted.
// The old server fingerprint included arbitrary extra properties. Compare
// stable validated fields in the same recent window, even after a claim.
// Free-text redaction can differ between receivers. When either rendering is
// redacted, require a separate inquiry rather than infer ownership from it.
const core = [
  '$.intakeV2.version', '$.intakeV2.inquiryType', '$.email',
  '$.intakeV2.event.eventType', '$.intakeV2.event.eventDate',
  '$.intakeV2.event.startTime', '$.intakeV2.event.endTime', '$.intakeV2.event.timeUnsure',
  '$.intakeV2.event.services', '$.intakeV2.event.countMode', '$.intakeV2.event.children',
  '$.intakeV2.event.allServices', '$.intakeV2.event.staffingModel',
].map(field => "'" + field + "'").join(',');
const textMatches = (field: 'notes' | 'selectedPackage') => {
  const saved = "coalesce(json_extract(earlier.canonical_payload_json,'$." + field + "'),'')";
  return '(' + saved + "=? OR instr(" + saved + ",'[redacted]')>0 OR instr(?,'[redacted]')>0)";
};

// Fingerprints belong to one adapter and page. The same validated V2
// inquiry can arrive from another form with a different coverage menu.
// Compare it across forms for review only, never for receipt recovery.
export const recentInquirySql =
  "SELECT 1 FROM website_intake AS earlier INDEXED BY website_intake_received_idx " +
  "WHERE earlier.received_at>=? AND (" +
  "(earlier.route=? AND earlier.source_page=? AND earlier.request_fingerprint IN (?,?,?)) OR (" +
  "json_extract(earlier.canonical_payload_json," + core + ")=json_extract(?," + core + ") AND " +
  textMatches('notes') + ' AND ' + textMatches('selectedPackage') + '))';

export function recentInquiryValues(canonical: CanonicalPlanMyPartyLead, route: string, cutoff: string,
  current: string, historical: string, content: string): D1Value[] {
  const v2 = canonical.intakeV2;
  if (!v2 || !canonical.sourcePage) throw Error('Missing intake details');
  const event = v2.inquiryType === 'quote' ? v2.event : null;
  const selected = event && {
    eventType: event.eventType, eventDate: event.eventDate, startTime: event.startTime, endTime: event.endTime,
    timeUnsure: event.timeUnsure, services: event.services, countMode: event.countMode,
    children: event.children, allServices: event.allServices, staffingModel: event.staffingModel,
  };
  const minimal = JSON.stringify({ email: canonical.email,
    intakeV2: { version: v2.version, inquiryType: v2.inquiryType, event: selected } });
  const notes = canonical.notes ?? '', offer = canonical.selectedPackage ?? '';
  return [cutoff, route, canonical.sourcePage, current, historical, content, minimal, notes, notes, offer, offer];
}

type Definition = { relation: string | null; barrier: string | null; objects: number };
type Admission = { status: 'absent' | 'drift' } | { status: 'verified'; relation: string; barrier: string };
const relationName = 'website_intake_admission_v2';
const barrierName = 'website_intake_require_admission_v2';
// Exact sqlite_schema SQL of both objects in the isolated rehearsal, separated
// by a newline. Matching a name alone cannot verify the guard's behavior.
const expected = 'xYOHuCLxRRjh3r3GprW7kX7lxsmgvV9iq58YspEqeL4=';

export async function inspectIntakeAdmission(db: D1Database): Promise<Admission> {
  const row = await db.prepare(
    "SELECT count(*) AS objects, max(CASE WHEN type='table' AND name=? THEN sql END) AS relation, " +
    "max(CASE WHEN type='trigger' AND name=? AND tbl_name='website_intake' THEN sql END) AS barrier " +
    "FROM sqlite_schema WHERE name IN (?,?)",
  ).bind(relationName, barrierName, relationName, barrierName).first<Definition>();
  if (row?.objects === 0) return { status: 'absent' };
  if (row?.objects !== 2 || !row.relation || !row.barrier) return { status: 'drift' };
  const bytes = new TextEncoder().encode(row.relation + '\n' + row.barrier);
  const stamp = await crypto.subtle.digest('SHA-256', bytes);
  if (btoa(String.fromCharCode(...new Uint8Array(stamp))) !== expected) return { status: 'drift' };
  return { status: 'verified', relation: row.relation, barrier: row.barrier };
}

// Existing receiver-only stores remain usable. They cannot certify a mixed-
// deployment cutover. A partial guard is an error, never a fallback.
// The marker is server-generated, contains no submitted key or contact data,
// and only exists within the D1 batch that arbitrates this specific receipt.
export async function protectedBatch<T>(db: D1Database, id: string, steps: D1PreparedStatement[]): Promise<D1Result<T>[]> {
  if (!db.batch) throw Error('Atomic storage unavailable');
  const admission = await inspectIntakeAdmission(db);
  if (admission.status !== 'verified') {
    console.warn('hfla_intake_admission_v2', { status: admission.status });
    if (admission.status === 'drift') throw Error('Inconsistent intake admission');
    return db.batch<T>(steps);
  }
  // Recheck the observed definitions inside the write. Fail the NOT NULL
  // constraint and roll back the batch if either object changed in between.
  const begin = db.prepare(
    'INSERT INTO website_intake_admission_v2 (writer) VALUES (CASE WHEN ' +
    "EXISTS (SELECT 1 FROM sqlite_schema WHERE type='table' AND name=? AND sql=?) AND " +
    "EXISTS (SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name=? AND sql=?) THEN ? ELSE NULL END)",
  ).bind(relationName, admission.relation, barrierName, admission.barrier, id);
  const end = db.prepare('DELETE FROM website_intake_admission_v2 WHERE writer=?').bind(id);
  const responses = await db.batch<T>([begin, ...steps, end]);
  if (responses.length !== steps.length + 2 || responses.some(row => row.success !== true) ||
      responses[0].meta?.changes !== 1 || responses[responses.length - 1].meta?.changes !== 1) {
    throw Error('Incomplete intake admission');
  }
  return responses.slice(1, -1);
}
