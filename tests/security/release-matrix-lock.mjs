import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { releasePlan } from '../../scripts/verify-release-checks.mjs';

const plan = releasePlan();
test('the independent adverse receipt and marker cases must block release', () => {
  for (const file of ['tests/api/receipt-independent-boundary.mjs',
    'tests/c9-transport/receipt-marker-isolation.mjs']) {
    const step = plan.filter(s => s.args.includes(file));
    assert.equal(step.length, 1, file);
    assert.equal(step[0].tool, 'node');
    assert.equal(step[0].args.includes('--test'), true);
    assert.throws(() => step[0].proof('# tests 0\n# pass 0\n'));
  }
});

test('mobile test builds must verify first-tap shortcuts and native pixels too', () => {
  for (const [id, tool, file] of [['mobile-entry','python','tests/api/mobile-entry-actions.py'],
    ['mobile-pixels','node','tests/api/mobile-header-pixels.mjs']]) {
    const step = plan.find(s => s.id === id);
    assert.equal(step?.tool, tool);
    assert.deepEqual(step.needs, ['mobile-build']);
    assert.equal(step.env.PUBLIC_TURNSTILE_SITE_KEY,'local-test-only');
    assert(step.args.includes(file) && step.args.includes('<mobile-v2>') && step.args.includes('<'+id+'>'));
    assert.throws(() => step.proof(''), 'missing browser counts');
  }
});

test('the required CI job runs the same full gate on its checked-out revision', () => {
  const workflow = readFileSync('.github/workflows/verify-release.yml','utf8');
  for (const line of ['fetch-depth: 0','persist-credentials: false','test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
    'npm ci','node scripts/guard-stripe-secrets.mjs','node tests/security/stripe-secret-guard.mjs',
    'python -m playwright install --with-deps chromium webkit','osv-scanner','loadRetained()',
    'git show "$OLD:package-lock.json"','run: npm run verify:release']) assert(workflow.includes(line),line);
  assert.doesNotMatch(workflow, /continue-on-error|HFLA_PRE_CARRIER=1|pull_request_target|pages deploy/);
});
