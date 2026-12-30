import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLeadAttributionRequest } from '../../functions/api/lead.ts';
import { parseQuoteAttributionRequest } from '../../src/lib/quote-request/delivery.ts';
import { filterSubmissionMarketing } from '../../src/lib/outcome-measurement/marketing-fields.ts';
import { syntheticGrant as consent } from '../wave4-server-fixtures.mjs';

const routes = [['/api/lead', parseLeadAttributionRequest, '/contact/'],
  ['/api/quote-request', parseQuoteAttributionRequest, '/plan-my-party/']];
const selectors = ['utm_source[fbclid]', 'filters.utm.medium[gbraid]', 'utm%255Fsource%255Bfbclid%255D',
  'utm[source][platform].w.braid', 'utm_source[0][other_click_id]'];

for (const [route, parse, source_page] of routes) {
  function submit(field, raw, label) {
    const touch = { at: Date.now() - 500, params: { gclid: 'TEST-Current', gbraid: 'TEST-Companion',
      utm_source: 'google', utm_medium: 'cpc', utm_source_platform: 'Google Ads',
      utm_term: 'prefix_' + label, utm_campaign: 'Spring_reddit', utm_id: 'Summer' } };
    const { fields, protection } = filterSubmissionMarketing({ intakeVersion: '2', source_page,
      wave4: { consent, first: touch, latest: touch }, extra: { [field]: raw },
      landing_page: '/' + label + '/', submit_landing_page: '/' + label + '/' });
    const parsed = parse(fields, new Request('https://example.test' + route));
    assert.ok(protection.conflict);
    assert.equal(parsed.gclid, null);
    assert.equal(parsed.gbraid, null);
    assert.equal(parsed.utmCampaign, 'Spring_reddit');
    assert.deepEqual(parsed.wave4.consent, consent);
    return { parsed, protection };
  }
  for (const field of selectors) {
    test(route + ' rejects an opaque echo under a mixed selector ' + field, () => {
      for (const [raw, label] of [['TEST-Other', 'TEST-Other'], ['%2554EST-Other', 'TEST-Other'],
        ['ＴＥＳＴ-Ｏｔｈｅｒ', 'TEST-Other'], ['TestMixed80', 'TestMixed80']]) {
        const { parsed, protection } = submit(field, raw, label);
        assert.equal(parsed.landingPage, null);
        assert.equal(parsed.utmTerm, null);
        assert.equal(JSON.stringify(parsed).includes(label), false);
        assert.equal(protection.redact('Quote $420 ' + label), 'Quote $420 [redacted]');
      }
    });
    test(route + ' preserves ordinary source language under ' + field, () => {
      for (const label of ['reddit', 'birthday-party', 'face-painting', '420']) {
        const { parsed, protection } = submit(field, label, label);
        assert.equal(parsed.landingPage, '/' + label + '/');
        assert.equal(parsed.utmTerm, 'prefix_' + label);
        assert.equal(protection.redact('Quote $420 ' + label), 'Quote $420 ' + label);
      }
    });
  }
}
