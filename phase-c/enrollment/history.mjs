// Private process only. Keep the rows, their identifiers and the lookup sets out of logs.
import { createHash } from 'node:crypto';

export const sha = value => createHash('sha256').update(value, 'utf8').digest('hex');
export const digestShape = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
export function check(condition, code) {
  if (!condition) throw new Error(code);
}
export function validBooking(id) {
  return typeof id === 'string' && /^BOOK-REAL-\d{8}-\d{3}$/.test(id);
}
const key = (kind, value) => sha('c102/' + kind + '/' + value);

// Run only in private custody. The independent digest must come from the reviewed readback.
// Match against every namespace to catch a processor-shaped historical payment ID.
export function historyRegister(records) {
  check(Array.isArray(records) && records.length === 41, 'history-count');
  const groups = { booking: new Set(), payment: new Set(), processor: new Set() };
  const entries = [];
  let principal = 0, jan = 0;
  for (const { booking, payment, intent, secondary, cents, kind } of records) {
    check(validBooking(booking) && typeof payment === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(payment) &&
      typeof intent === 'string' && /^pi_[A-Za-z0-9]+$/.test(intent) &&
      typeof secondary === 'string' && /^(ch|py)_[A-Za-z0-9]+$/.test(secondary) &&
      Number.isSafeInteger(cents) && cents > 0, 'history-shape');
    if (kind === 'retainer') {
      check(booking.endsWith('-245') && cents === 4000, 'jan');
      jan++;
    } else {
      check(kind === 'reconciled' && !booking.endsWith('-245'), 'cohort');
      principal += cents;
    }
    const row = [key('booking', booking), key('payment', payment), key('processor', intent), key('processor', secondary)];
    groups.booking.add(row[0]);
    groups.payment.add(row[1]);
    groups.processor.add(row[2]).add(row[3]);
    entries.push(sha(JSON.stringify([...row, kind, cents])));
  }
  check(jan === 1 && principal === 1_334_400 && groups.booking.size === 41 &&
    groups.payment.size === 41 && groups.processor.size === 82, 'history-integrity');
  const root = sha(JSON.stringify(entries.sort()));
  function blocked(value) {
    return !value || Object.entries(groups).some(([k, set]) => set.has(key(k, value)));
  }
  return Object.freeze({ root, blocked });
}

export function exclusionGuard(records, reviewedRoot) {
  const guard = historyRegister(records);
  check(digestShape(reviewedRoot) && guard.root === reviewedRoot, 'history-pin');
  return Object.freeze({
    assertNew(...references) {
      check(references.length > 0 && references.every(s => typeof s === 'string' && !guard.blocked(s)), 'consumed');
    }
  });
}
