import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  checkChild, checkIdentity, checkScanner, checkOsv, checkTap, checkBrowsers,
  childEnvironment, lintSource, releasePlan,
} from '../../scripts/verify-release-checks.mjs';

const head = 'a'.repeat(40);
const tree = 'b'.repeat(40);

test('source must be clean, unchanged, and match every supplied full release SHA', () => {
  const source = { head, tree, status: '' };
  checkIdentity(source, source, { GITHUB_SHA: head });
  for (const change of [{ status: '?? untracked' }, { head: tree }, { tree: head }]) {
    assert.throws(() => checkIdentity(source, { ...source, ...change }, {}));
  }
  for (const value of [head.slice(0, 8), tree, '', head.toUpperCase()]) {
    assert.throws(() => checkIdentity(source, source, { CF_PAGES_COMMIT_SHA: head, GITHUB_SHA: value }));
  }
});

test('a failed, missing, timed out, or signalled child cannot pass', () => {
  const result = { status: 0, stdout: 'ok', signal: null };
  checkChild(result);
  for (const change of [{ status: 1 }, { status: null }, { signal: 'SIGKILL' }, { error: Error('timeout') }]) {
    assert.throws(() => checkChild({ ...result, ...change }));
  }
});

test('an empty suite, skip, TODO, incomplete TAP or incomplete engine pair fails closed', () => {
  const tap = '# tests 3\n# pass 3\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
  checkTap(tap, 3);
  for (const field of ['fail', 'cancelled', 'skipped', 'todo']) {
    assert.throws(() => checkTap(tap.replace(field + ' 0', field + ' 1'), 3));
  }
  assert.throws(() => checkTap(tap, 4));
  assert.throws(() => checkTap('', 1));
  const marks = ['gclid', 'gbraid', 'wbraid', 'denied'];
  const proof = ['chromium', 'webkit'].flatMap(engine => marks.map(m => 'PASS ' + engine + ' ' + m)).join('\n');
  checkBrowsers(proof);
  assert.throws(() => checkBrowsers(proof.replace('webkit denied', 'chromium denied')));
  assert.throws(() => checkBrowsers('PASS local'));
});

test('scanner output is bound to the actual scanner, revision and tree', () => {
  const digest = 'a'.repeat(64);
  const report = { ok: true, self_scanned: true, worktree_clean: true, prohibited_findings: 0,
    scanner_sha256: digest, head, tree, files_scanned: 20 };
  checkScanner(report, { head, tree }, digest);
  for (const change of [{ ok: false }, { self_scanned: false }, { worktree_clean: false }, { files_scanned: 0 },
    { head: tree }, { tree: head }, { scanner_sha256: 'changed' }, { prohibited_findings: 1 }]) {
    assert.throws(() => checkScanner({ ...report, ...change }, { head, tree }, digest));
  }
});

test('OSV must cover the complete public lock with no findings, even with a zero status', () => {
  const pkg = { package: { name: 'example', version: '1.0.0', ecosystem: 'npm' } };
  const report = { results: [{ source: { type: 'lockfile' }, packages: [pkg] }] };
  const expected = ['example@1.0.0'];
  checkOsv(report, expected);
  assert.throws(() => checkOsv(report, ['example@2.0.0']));
  assert.throws(() => checkOsv({ results: [] }, expected));
  pkg.vulnerabilities = [{ id: 'synthetic' }];
  assert.throws(() => checkOsv(report, expected));
});

test('subprocesses have no ambient credentials, mode overrides or inherited interpreter switches', () => {
  const env = childEnvironment({ Path: 'bin', HOME: 'home', HFLA_LOCAL_DEMO: '1', NODE_OPTIONS: 'x',
    PYTHONOPTIMIZE: '1', GITHUB_TOKEN: 'example', CF_PAGES: '1', BASE_URL: 'example' });
  assert.equal(env.Path, 'bin');
  for (const key of ['HFLA_LOCAL_DEMO', 'NODE_OPTIONS', 'PYTHONOPTIMIZE', 'GITHUB_TOKEN', 'CF_PAGES', 'BASE_URL']) {
    assert.equal(Object.hasOwn(env, key), false);
  }
  assert.equal(env.GIT_ALLOW_PROTOCOL, 'file');
});

test('lint checks parsed program structure and syntax', () => {
  lintSource('test.mjs', 'const value = "debugger";');
  for (const code of ['debugger;', 'const = 1;', 'test.only("focus", () => {});']) {
    assert.throws(() => lintSource('test.mjs', code));
  }
});

test('serial release plan includes the retained CI matrix, dual engines, security and local D1', () => {
  const steps = releasePlan();
  assert.equal(new Set(steps.map(step => step.id)).size, steps.length);
  const commands = steps.map(step => step.args.join(' ')).join('\n');
  for (const name of [
    'guard:owner-baseline', 'scripts/verify-stage-a.mjs', 'stage-a-workerd.mjs --self-test',
    'scan:outcome-measurement', 'verify:outcome-measurement-coverage', 'scripts/validate-booking-engine.mjs',
    'scripts/validate-wizard-recommendation.mjs', 'tests/api/challenge-v2.mjs', 'tests/api/asset-continuity.mjs',
    'tests/api/turnstile-boundary.mjs', 'tests/api/contact-monitors.mjs', 'tests/api/release-manifest.mjs',
    'tests/api/stage_a_preview.py --local', 'tests/api/v2-conversion.py', 'pages functions build', 'scan source',
  ]) assert.ok(commands.includes(name), name);
  assert.ok(steps.some(s => s.tool === 'npm' && s.args.join(' ') === 'test'));
  assert.ok(steps.filter(s => s.args.join(' ') === 'run build').length >= 7);
  assert.doesNotMatch(commands, /run verify:release|evidence:outcome|--remote|pages deploy|stage_a_preview\.py --preview/);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pkg.scripts['verify:release'], 'node scripts/verify-release.mjs');
  assert.doesNotMatch(pkg.scripts.build, /verify:release/);
});
