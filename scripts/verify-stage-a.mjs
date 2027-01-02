import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const suites = [
  'tests/api/intake-d1-local.mjs',
  'tests/api/phase2a-intake.mjs',
  'tests/api/p0-email-only.mjs',
  'tests/api/consent-intake.mjs',
  'tests/api/offline-conversions.mjs',
  'tests/api/intake-callback.mjs',
  'tests/api/intake-maintenance.mjs',
  'tests/api/intake-proof.mjs',
  'tests/api/intake-watch.mjs',
  'tests/c9-transport/consent.mjs',
  'tests/cpf-destination.mjs',
  'tests/wave4-browser.mjs',
  'tests/conversion-handoff.mjs',
  'tests/private-attribution.mjs',
  'tests/api/preview-reviews.mjs',
];
const minimumTests = 172; // Includes permit diagnostics, GPC and the operator-only attribution lookup.

// Node can count an empty test module as a passing file.
for (const file of suites) {
  if (!readFileSync(new URL(file, root), 'utf8').trim()) throw new Error('Empty test file: ' + file);
}

const { error, status, stdout } = spawnSync(process.execPath, [
  '--experimental-strip-types', '--test', '--test-reporter=tap', ...suites,
], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
if (error) throw error;
process.stdout.write(stdout);

// The runner exits successfully for skipped and TODO tests. Require a complete TAP summary.
const counts = Object.fromEntries(
  [...stdout.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)]
    .map(([, name, count]) => [name, Number(count)]),
);
if (status !== 0 || !(counts.pass >= minimumTests) || counts.tests !== counts.pass ||
    counts.fail !== 0 || counts.cancelled !== 0 || counts.skipped !== 0 || counts.todo !== 0) {
  console.error('Stage A requires at least %d passes and zero failures, cancellations, skips or TODOs.', minimumTests);
  process.exitCode = 1;
}
