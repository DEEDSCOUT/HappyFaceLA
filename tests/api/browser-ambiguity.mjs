import assert from 'node:assert/strict';
import test from 'node:test';
import { asJson, site } from '../wave4-browser-fixture.mjs';

const ambiguous = [
  'rdt_cid[0][value]', 'rdt_cid[network]', 'rdt_cid[network', 'utm_source[network]', 'utm_medium[0][value]',
  'utm_source_platform[network]', 'gclid[second]', 'srsltid[shopping]', 'filters[utm_source]',
  'amp;utm_source', 'amp;amp;utm_medium', 'amp%3Brdt_cid', 'utm_source%255Bnetwork%255D',
  'fbclid%3Dabc', 'ref%26msclkid', 'fbclid=abc', 'rdt%25255Fcid', 'rdt%2525255Fcid',
  'rdt%5Fcid%', 'rdt%ZZcid', 'utm%ZZ_source', 'rdt%FFcid', 'rdt\uFFFDcid', 'invalid\uFFFDkey',
  'rdt_cid', 'msclkid', 'UTM_SOURCE', 'utm%5Fsource',
];

const pair = 'gclid=TEST-Current&gbraid=TEST-Companion';
const assertEmpty = page => {
  assert.equal(page.m.snapshot().latest, null);
  assert.equal(page.m.snapshot().first, null);
};

for (const field of ambiguous) {
  test('suppress ambiguous parsed or stored field ' + field, () => {
    for (const clicks of ['', 'gclid=TEST-Current&', pair + '&']) {
      const s = site();
      s.open('/?gclid=TEST-Prior').accept();
      s.advance(10);
      const now = s.open('/?service=painting&' + clicks + new URLSearchParams([[field, 'reddit']]));
      assert.equal(now.url, '/?service=painting');
      assertEmpty(now);
      assertEmpty(s.open('/contact/'));
    }
    const s = site();
    s.open('/?' + pair).accept();
    const key = 'hfla_evidence_v4';
    const stored = JSON.parse(s.localStorage.getItem(key));
    for (const touch of [stored.first, stored.latest]) touch.params[field] = 'reddit';
    s.localStorage.setItem(key, JSON.stringify(stored));
    assertEmpty(s.open('/contact/'));
  });
}

test('copied links, broken escapes, assignment fragments and repeated query keys do not earn credit', () => {
  for (const extra of [
    'amp;utm_source=reddit', 'rdt_cid[0][value]=other', 'rdt%2525255Fcid=other', 'rdt%FFcid=other',
    'rdt%255Fcid%25=other', 'rdt%ZZcid=other', 'fbclid%3Dabc', 'msclkid=other',
    'g%63lid=TEST-Current', 'gbraid=TEST-Another', 'utm_source=reddit&utm_source=google',
  ]) {
    const p = site().open('/?' + pair + '&' + extra);
    p.accept();
    assert.equal(p.url, '/');
    assertEmpty(p);
  }
});

test('normal URL decoding, independent filters, encoded values and a legitimate pair remain usable', () => {
  const s = site();
  const visit = s.open('/?g%63lid=TEST%2DCurrent&gbraid=TEST-Companion&utm%5Fsource=google&utm_medium=cpc' +
    '&utm_campaign=Summer%20Party&filters%5Bregion%5D=west&service=paint%20only&discount=20%25');
  visit.accept();
  const location = new URL(visit.url, 'https://example.test');
  assert.equal(location.searchParams.get('service'), 'paint only');
  assert.equal(location.searchParams.get('filters[region]'), 'west');
  assert.equal(location.searchParams.get('discount'), '20%');
  for (const page of [visit, s.open('/contact/')]) {
    assert.deepEqual(asJson(page.m.snapshot().latest.params), {
      gclid: 'TEST-Current', gbraid: 'TEST-Companion', utm_source: 'google',
      utm_medium: 'cpc', utm_campaign: 'Summer Party',
    });
  }
  visit.reject();
  assertEmpty(s.open('/contact/'));
});
