import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asJson, site } from '../wave4-browser-fixture.mjs';

const key = 'hfla_evidence_v4';
const pair = { gclid: 'TEST-Current', gbraid: 'TEST-Companion' };
const channels = { utm_source: 'Google', utm_medium: 'cpc' };
const labels = { utm_campaign: 'Spring_Reddit', utm_content: 'hero' };

for (const field of ['utmSourceFbclid', 'utmSourceFBCLID', 'utm%2553ourceFbclid', 'utmsourcefbclid',
  'utm_source[fbclid]', 'utm[source][fbclid]']) {
  test('mixed source selector cannot carry an opaque campaign echo / ' + field, () => {
    for (const [value, copy] of [['TEST-Other', 'TEST-Other'], ['AbCdEfGhIjKl', 'AbCdEfGhIjKl'],
      ['%2554EST-Other', 'TEST-Other'], ['ＴＥＳＴ-Ｏｔｈｅｒ', 'TEST-Other'], ['TestMixed80', 'TestMixed80']]) {
      const browser = site();
      const params = { ...pair, ...channels, [field]: value, utm_campaign: 'Spring_' + copy, utm_content: 'hero' };
      const entry = browser.open('/?service=painting&' + new URLSearchParams(params));
      entry.accept();
      assert.equal(entry.url, '/?service=painting');
      const expected = { utm_medium: 'cpc', utm_content: 'hero' };
      assert.deepEqual(asJson(entry.m.snapshot().latest.params), expected);
      const saved = JSON.parse(browser.localStorage.getItem(key));
      for (const touch of [saved.first, saved.latest]) touch.params = params;
      browser.localStorage.setItem(key, JSON.stringify(saved));
      const current = browser.open('/contact/').m.snapshot();
      assert.equal(current.attributionConflict, true);
      assert.deepEqual(asJson(current.first.params), expected);
      assert.deepEqual(asJson(current.latest.params), expected);
      assert(!browser.localStorage.getItem(key).includes(copy));
    }
  });
}

// All reserved, non-identifier values rejected by intake-conflicts.ts.
const placeholders = ['not_provided', 'redacted', 'google_marker', 'undefined', 'placeholder', 'unknown'];
for (const [name, extra] of [
  ['shopping click', { srsltid: 'TEST-Other' }],
  ['platform alias', { 'utm[source][platform][network]': 'reddit' }],
  ['incompatible platform', { utm_source_platform: 'Other' }],
  ...placeholders.map(value => ['placeholder ' + value, { gclid: value }]),
]) {
  test(name + ' vetoes the visit but preserves ordinary campaign details', () => {
    const browser = site();
    const query = new URLSearchParams({ ...pair, ...channels, ...labels, ...extra });
    const entry = browser.open('/?' + query);
    entry.accept();
    for (const page of [entry, browser.open('/contact/')]) {
      const snapshot = page.m.snapshot();
      assert.equal(snapshot.attributionConflict, true);
      assert.equal(snapshot.latest.params.gclid, undefined);
      assert.equal(snapshot.latest.params.gbraid, undefined);
      assert.equal(snapshot.latest.params.utm_campaign, labels.utm_campaign);
    }
    entry.reject();
    assert.equal(browser.localStorage.getItem(key), null);
    assert.equal(browser.open('/contact/').m.snapshot().attributionConflict, undefined);
  });
}

test('ordinary channel values and functional selectors survive independently', () => {
  const page = site().open('/?hair_braid=classic&filters.euclid=west&' +
    new URLSearchParams({ ...pair, ...labels, 'utm[source][gclid]': 'reddit' }));
  page.accept();
  assert.equal(page.url, '/?hair_braid=classic&filters.euclid=west');
  assert.deepEqual(asJson(page.m.snapshot().latest.params), labels);
});
