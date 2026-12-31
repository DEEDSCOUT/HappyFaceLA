import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const pins = [
  ['tests/api/transition-ownership.mjs', '95851dc27cf6eb98b792a6e8b6320dcdd6c0ebba87c456ffcb49e091c0261a10'],
  ['tests/api/cutover-cross-form.mjs', 'b2421c445cb30269b291837184b2f7df57362e1762c49585acf38f10ec6e3010'],
  ['tests/api/cutover-effect-recovery.mjs', '7c75dbe81c605476d1749d24aff08bbc6100199cf32f763b790591473b6e7a6c'],
  ['tests/api/address-clock.mjs', '647119a2460b0b320817e558e72697c332bacdae05e937d84ad6ce9c65f255d9'],
  ['tests/api/continuity-admission.mjs', '3a2a46f3f05074705a067f705587e868893be0145257676b08bdd15461385515'],
  ['tests/security/miniflare-ws.mjs', '611c7f8a26c3fd0f741abb59da76327e1458aff7792e1afa57c6c9af2f7f4e96'],
  ['tests/security/release-diagnostics.mjs', '1b08a37d80783674cd4e2772b8cd09e5fb8f4d226d7e1adb94b61a7867e1784a'],
  ['tests/api/continuity-retirement.mjs', 'b6144026c18ddf6a2232916aae0c1a529b309064c296f6e71c78ed1d70225088'],
  ['tests/api/continuity-partitions.mjs', 'b9663ef2d86455a3a8e9a214efcb412b65f99f348683b8a0182f9eeb30a474d3'],
  ['tests/api/intake-projections.mjs', 'cf0563f82539e00be25d4667eb3445080c8e73918ef4a25c0a00ca3a027e94ed'],
  ['tests/api/recovered-owner.mjs', '08f3a1487a8c723e8045292e9e5cfc77f8d10ab29251e741eb307d333bee8c98'],
  ['tests/api/recovered-owner-isolation.mjs', '4fc0698fb0fb9e4f3bbfc2870d3d1ec51127099ebb22be67332560620f96e981'],
  ['tests/api/recovered-owner-backup.mjs', '52f3c97c572ad589072013d3a0b5ff076a8feb21ca356abd77f87db868b9e370'],
  ['tests/api/continuity-fixture.mjs', '97f9a8a4a2126c66bbd13f00f8f6846cfee8af12320f5bf24e1228f3d98b4a96'],
  ['tests/api/continuity-private.sql', '040b10ea172aa5da525fe58921270996ad374dd8417c9556be1e0ca7ff4a57e5'],
  ['tests/api/cutover-effect-sink.mjs', '10eacfad2ff2ce9db452c81fce5fa53adc42f8ae1906eda02b4dab8d8a5fc7a8'],
  ['tests/api/transition-router.mjs', '7bf1ba22d6a17c30e69c83c87cf9ac55866ce68465b9ad70e8cae869e1457c20'],
  ['scripts/intake-transition.mjs', 'c51e51c3e90c4843d545169fd253e4dc5548e74109ee5dba7dd1f9eb3cad3b93'],
];
const suites = [
  ['tests/api/transition-ownership.mjs', 34],
  ['tests/api/cutover-cross-form.mjs', 31],
  ['tests/api/cutover-effect-recovery.mjs', 16],
  ['tests/api/address-clock.mjs', 14],
  ['tests/api/continuity-admission.mjs', 36],
  ['tests/security/miniflare-ws.mjs', 1],
  ['tests/security/release-diagnostics.mjs', 6],
  ['tests/api/continuity-retirement.mjs', 32],
  ['tests/api/continuity-partitions.mjs', 52],
  ['tests/api/intake-projections.mjs', 14],
  ['tests/api/recovered-owner.mjs', 14],
  ['tests/api/recovered-owner-isolation.mjs', 13],
  ['tests/api/recovered-owner-backup.mjs', 6],
  ['tests/security/release-intake-inventory.mjs', 2],
];

test('locked intake tests, transition controller and supporting fixtures have not changed', () => {
  for (const [file, digest] of pins) {
    assert.equal(createHash('sha256').update(readFileSync(file)).digest('hex'),digest,file);
  }
});

test('require each intake suite once and reject incomplete runs', () => {
  const plan = releasePlan();
  for (const [file,count] of suites) {
    const match = plan.filter(step => step.args.includes(file));
    assert.equal(match.length,1,file);
    const [{tool,args,proof}] = match;
    assert.equal(tool,'node');
    assert.deepEqual(args,['--experimental-strip-types','--test','--test-reporter=tap',file]);
    const tap = n => ['# tests '+n,'# pass '+n,'# fail 0','# cancelled 0','# skipped 0','# todo 0'].join('\n');
    assert.equal(proof(tap(count)),count);
    for (const wrong of [0,count-1,count+1]) assert.throws(() => proof(tap(wrong)));
    for (const flag of ['fail','cancelled','skipped','todo']) {
      assert.throws(() => proof(tap(count).replace('# '+flag+' 0','# '+flag+' 1')));
    }
  }
});
