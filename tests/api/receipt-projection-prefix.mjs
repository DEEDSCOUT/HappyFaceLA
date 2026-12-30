// Isolate corroboration from delivery. Exercise both parser projections and
// the same display-text predicate used before either V2 receipt is built.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseLeadAttributionRequest } from '../../functions/api/lead.ts';
import { parseQuoteAttributionRequest } from '../../src/lib/quote-request/delivery.ts';
import { filterSubmissionMarketing } from '../../src/lib/outcome-measurement/marketing-fields.ts';
import { syntheticGrant as consent } from '../wave4-server-fixtures.mjs';

for (const [route, source_page, parse] of [
  ['/api/lead', '/contact/', parseLeadAttributionRequest],
  ['/api/quote-request', '/plan-my-party/', parseQuoteAttributionRequest],
]) {
  for (const [label, click, remove] of [
    ['STEM-Fair', 'TEST-Paid', false],
    ['UCLA-Festival', 'TEST-Paid', false],
    ['STEM-Fair', null, false],
    ['TEST-Sample', 'TEST-Paid', true],
    ['AbCdEfGhIjKl', null, true],
  ]) {
    test(route + ' mixed channel value ' + label + (click ? ' with click' : ' without click'), () => {
      const params = { utm_medium: 'cpc', utm_source: 'google', utm_campaign: 'Events_' + label };
      if (click) params.gclid = click;
      const latest = { at: Date.now() - 400, params };
      const input = { intakeVersion: '2', source_page, specialRequests: 'Event ' + label, city: label, venueName: label,
        extra: { 'utm_source[fbclid]': label }, landing_page: '/' + label + '/', wave4: { consent, latest } };
      const { fields, protection } = filterSubmissionMarketing(input, JSON.stringify(input));
      const attribution = parse(fields, new Request('https://example.test' + route));
      assert.equal(protection.conflict, true);
      assert.equal(attribution.gclid, null);
      assert.equal(attribution.utmSource, null);
      assert.equal(attribution.utmMedium, 'cpc');
      assert.equal(attribution.utmCampaign, remove ? null : params.utm_campaign);
      assert.equal(attribution.landingPage, remove ? null : input.landing_page);
      for (const value of [input.specialRequests, input.city, input.venueName]) {
        assert.equal(protection.redact(value), remove ? value.replace(label, '[redacted]') : value);
      }
    });
  }
}
