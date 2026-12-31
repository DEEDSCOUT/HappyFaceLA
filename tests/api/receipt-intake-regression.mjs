import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLeadAttributionRequest } from '../../functions/api/lead.ts';
import { parseQuoteAttributionRequest } from '../../src/lib/quote-request/delivery.ts';
import { filterSubmissionMarketing } from '../../src/lib/outcome-measurement/marketing-fields.ts';
import { syntheticGrant as consent } from '../wave4-server-fixtures.mjs';

const gclid = 'TEST-IntakeGoogle';
const gbraid = 'TEST-IntakeBraid';
for (const [route, parse, source_page] of [
  ['/api/lead', parseLeadAttributionRequest, '/contact/'],
  ['/api/quote-request', parseQuoteAttributionRequest, '/plan-my-party/'],
]) {
  function clicks(params) {
    const latest = { at: Date.now() - 1000, params };
    const { fields } = filterSubmissionMarketing({ intakeVersion: '2', source_page, wave4: { consent, latest } });
    const row = parse(fields, new Request('https://example.test' + route));
    return [row.gclid, row.gbraid, row.submitGclid, row.submitGbraid];
  }
  test(route + ' keeps both consented identifiers from the same touch', () => {
    assert.deepEqual(clicks({ gclid, gbraid }), [gclid, gbraid, gclid, gbraid]);
  });
  test(route + ' never turns a malformed pair into a usable single identifier', () => {
    assert.deepEqual(clicks({ gclid, gbraid: 'TEST-invalid braid' }), [null, null, null, null]);
  });
  test(route + ' never drops a shopping marker to retain a single click', () => {
    assert.deepEqual(clicks({ gclid, srsltid: 'TEST-OtherSource' }), [null, null, null, null]);
  });
}
