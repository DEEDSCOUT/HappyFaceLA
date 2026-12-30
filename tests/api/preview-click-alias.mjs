import assert from 'node:assert/strict';
import test from 'node:test';
import { asJson, site } from '../wave4-browser-fixture.mjs';

const conflicts = [
  ['rdt_cid', 'TEST-Other'], ['RDT.CID', 'TEST-Other'], ['rdt_cid[2]', 'TEST-Other'],
  ['rdt%5Fcid', 'TEST-Other'], ['rdt%255Fcid', 'TEST-Other'], ['rdtclid', 'TEST-Other'],
  ['utm_source[0]', 'reddit'], ['utm_medium[0]', 'referral'], ['utm_source[12]', 'google'],
  ['utm_source%5B0%5D', 'reddit'], ['utm%255Fmedium%255B1%255D', 'cpc'],
  ['utm_source_platform[0]', 'other'], ['gclid[1]', 'TEST-Other'], ['srsltid[0]', 'TEST-Other'],
];

for (const [field, value] of conflicts) {
  test(field + ' cannot leave an identifier, revive a previous click or leak in the location', () => {
    for (const prefix of ['', 'gclid=TEST-Current&', 'gclid=TEST-Current&gbraid=TEST-Braid&']) {
      const s = site();
      s.open('/?gclid=TEST-Prior').accept();
      s.advance(20);
      const visit = s.open('/?service=painting&' + prefix + new URLSearchParams([[field, value]]));
      assert.equal(visit.url, '/?service=painting');
      for (const page of [visit, s.open('/contact/')]) {
        const snapshot = page.m.snapshot();
        assert.equal(snapshot.latest, null);
        assert.equal(snapshot.first, null);
      }
    }
    const direct = site().open('/?gclid=TEST-Current&' + field + '=' + value);
    direct.accept();
    assert.equal(direct.url, '/');
    assert.equal(direct.m.snapshot().latest, null);
  });
}

test('safe campaign text survives an indexed conflict without copying a Google identifier', () => {
  const s = site();
  const page = s.open('/?gclid=TEST-Current&gbraid=TEST-Braid&utm_campaign=Spring&utm_medium[0]=cpc');
  page.accept();
  assert.deepEqual(asJson(page.m.snapshot().latest.params), { utm_campaign: 'Spring' });
  const key = 'hfla_evidence_v4';
  const stored = JSON.parse(s.localStorage.getItem(key));
  Object.assign(stored.latest.params, { gclid: 'TEST-Current', rdt_cid: 'TEST-Other' });
  s.localStorage.setItem(key, JSON.stringify(stored));
  assert.deepEqual(asJson(s.open('/contact/').m.snapshot().latest.params), { utm_campaign: 'Spring' });
});

test('a consented landing pair stays together, separate visits do not form a pair and withdrawal clears both', () => {
  const s = site();
  const landing = s.open('/?gclid=TEST-Current&gbraid=TEST-Braid&utm_source=google&utm_medium=cpc');
  assert.equal(landing.m.snapshot().latest, null);
  landing.accept();
  const paired = { gclid: 'TEST-Current', gbraid: 'TEST-Braid', utm_source: 'google', utm_medium: 'cpc' };
  assert.deepEqual(asJson(s.open('/contact/').m.snapshot().latest.params), paired);
  s.advance(20);
  const next = s.open('/?gbraid=TEST-NextBraid');
  assert.deepEqual(asJson(next.m.snapshot().latest.params), { gbraid: 'TEST-NextBraid' });
  next.reject();
  const snapshot = s.open('/contact/').m.snapshot();
  assert.equal(snapshot.first, null);
  assert.equal(snapshot.latest, null);
  assert.equal(s.localStorage.getItem('hfla_evidence_v4'), null);
});
