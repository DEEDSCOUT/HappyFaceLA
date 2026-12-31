import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanOutcomeMeasurementSecurity } from '../../scripts/scan-outcome-measurement-slice1-security.mjs';

test('only complete inventory digests, UUIDs and matching column names are skipped', () => {
  const phone = ['202', '000', '0101'].join('-');
  const digest = 'a'.repeat(54) + phone.replaceAll('-', '');
  const pin = `['tests/api/sample.mjs', '${digest}']`;
  const generation = `generation: '${['00000000', '0000', '4000', '8000', '1'.padStart(12, '0')].join('-')}'`;
  const keys = ['gclid', 'gbraid', 'wbraid'];
  const mapping = keys.map(key => `${key}: '${key}'`).join(', ');
  const phoneRule = 'non_fixture_phone_literal';
  const clickRule = 'non_synthetic_click_id_literal';
  const email = ['sample', 'example.invalid'].join('@');
  const cases = [
    [pin], [generation], [mapping],
    [`${pin}, '${phone}'`, phoneRule],
    [`${generation}, phone: '${phone}'`, phoneRule],
    [`${pin}, '${email}'`, 'non_fixture_email_literal'],
    [pin.replace('aaa', 'aa'), phoneRule],
    [pin.replace('aaa', '555') + `, '${phone}'`, phoneRule],
    [generation.replace('4000', '400'), phoneRule],
    ...keys.map(key => [`${mapping}, ${key}: 'sample-identifier'`, clickRule]),
    [`${keys[0]}: '${keys[1]}'`, clickRule],
    [`${keys[0]} = '${keys[0]}'`, clickRule],
    [`${keys[0]}: '${'a'.repeat(64)}'`, clickRule],
    [`${keys[0]}: 'SyntheticTagOnly'`, clickRule],
  ];
  // Supplemental input must not inherit a synthetic fixture's privileges.
  const file = 'tests/api/sample-fixture.mjs';
  const report = scanOutcomeMeasurementSecurity({
    additionalSources: { [file]: cases.map(([source]) => source).join('\n') },
  });
  assert.deepEqual(report.findings.filter(hit => hit.file === file),
    cases.flatMap(([, rule], index) => rule ? [{ rule, file, line: index + 1 }] : []));
  assert.ok(!JSON.stringify(report).includes(phone));
  assert.ok(!JSON.stringify(report).includes(email));
});
