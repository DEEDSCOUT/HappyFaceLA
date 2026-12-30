import assert from 'node:assert/strict';
import test from 'node:test';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

test('the archived and current manifests, graph tests and browser variants are independent and mandatory', () => {
  const steps = releasePlan();
  const at = id => steps.find(step => step.id === id);
  const includes = (id, file) => assert(at(id)?.args.includes(file), id + ' ' + file);
  includes('original-c9', 'tests/c9/release.test.mjs');
  includes('original-retained', 'tests/api/asset-continuity.mjs');
  includes('original-retained', 'tests/api/release-manifest.mjs');
  includes('original-retained', 'tests/api/contact-monitors.mjs');
  for (const variant of ['v1', 'v2', 'keyed', 'legacy-consent', 'previous', 'current', 'preview', 'pages']) {
    includes(variant + '-catalog', 'tests/api/current-catalog.mjs');
    includes(variant + '-catalog', 'tests/security/verify-release-headers.mjs');
    assert.equal(at(variant + '-catalog').variant, variant);
  }
  includes('continuity', 'tests/api/current-continuity.mjs');
  assert.deepEqual(at('continuity').needs, ['v1']);
  assert.equal(at('continuity').variant, 'v2');
  for (const id of ['current-browser', 'recovery', 'recovery-webkit', 'consent-period', 'address', 'prechoice']) {
    assert.equal(at(id).variant, 'current');
    assert.equal(at(id).env.PUBLIC_TURNSTILE_SITE_KEY, 'test-qualification');
    assert.equal(at(id).env.HFLA_CPF_PRODUCTION_GOOGLE, 'approved');
    assert.equal(at(id).env.CF_PAGES, undefined);
  }
  includes('preview-address', '--preview');
  assert.equal(at('preview-address').env.CF_PAGES, '1');
  assert.equal(at('preview-address').env.HFLA_CPF_PRODUCTION_GOOGLE, 'approved');
  assert.equal(at('mobile-build').env.PUBLIC_TURNSTILE_SITE_KEY, 'local-test-only');
  assert.equal(at('mobile-build').env.HFLA_CPF_PRODUCTION_GOOGLE, undefined);
  assert.deepEqual(at('mobile').needs, ['mobile-build']);
  for (const file of [
    'tests/api/receipt-final-admission.mjs', 'tests/api/receipt-compound-echo.mjs',
    'tests/api/receipt-conflicts.mjs', 'tests/api/receipt-intake-regression.mjs',
    'tests/api/structured-attribution.mjs', 'tests/api/browser-ambiguity.mjs',
    'tests/api/preview-click-alias.mjs', 'tests/api/preview-binding-regression.mjs',
    'tests/api/selector-roles.mjs', 'tests/api/address-echo.mjs', 'tests/api/stored-address.mjs',
    'tests/c9-transport/consent-period.mjs', 'tests/c9-transport/consent-restoration.mjs',
  ]) includes('integrated-handlers', file);
});
