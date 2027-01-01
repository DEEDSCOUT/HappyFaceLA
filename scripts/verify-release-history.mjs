// Reproduce the frozen contracts with their own compiler and exact revision.
// Never import a historical module or copy historical output into the active site.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkTap, childEnvironment } from './verify-release-checks.mjs';

const versions = {
  c9: '6872e8f4f0aca7067a4b6c05d30afb72dbb3a166',
  consent: 'd822e8b427487b2f43da6f4b9aa480ca295cb776',
  retained: 'e677864b0fbe10904778dcce5ed0bfd74f5b031a',
};
const [, , mode, ...suites] = process.argv;
assert(Object.hasOwn(versions, mode));
const revision = versions[mode];
const locked = '11385decb1d803f2fa7120dd632fbf2789257a185269be524f54ce5d0366a8b2';
const env = { ...childEnvironment(process.env), COMMIT_SHA: revision };
const scratch = mkdtempSync(resolve('.astro', 'history-'));
const cwd = join(scratch, 'repo');
const run = (bin, args, flags = {}) => execFileSync(bin, args, {
  cwd, env: { ...env, ...flags }, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  timeout: 300_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
});
const git = (...args) => run('git', args).trim();
const node = (args, flags) => run(process.execPath, args, flags);
const read = path => readFileSync(join(cwd, path));
// Direct node invocations have no npm_execpath. Use the CLI bundled with
// this Node installation, keeping the same executable and offline policy.
const npmCli = process.env.npm_execpath || join(dirname(process.execPath),
  process.platform === 'win32' ? '.' : '../lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npm = (args, flags) => node([npmCli, '--silent', ...args], flags);
const test = (path, flags) => checkTap(node(['--test', '--test-reporter=tap', path], flags), 1);
const preload = join(scratch, 'retained-clock.mjs');
const receipt = join(scratch, 'retained-clock.used');

// The retained bridge rebuilds two archives with a fresh environment. Only the
// prior compiler needs its commit instant to reproduce the frozen HTML bytes.
function prepareRetainedClock() {
  writeFileSync(preload, `
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { closeSync, openSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { isMainThread } from 'node:worker_threads';

const root = join(import.meta.dirname, 'repo');
const astro = join(root, 'node_modules/astro/bin/astro.mjs');
const prior = '${versions.c9}';
if (isMainThread && process.argv[1] === join(root, 'scripts/build-paired.mjs')) {
  const { execFileSync } = childProcess;
  childProcess.execFileSync = (bin, args, options) => {
    if (bin === process.execPath && options?.cwd) {
      const archive = dirname(options.cwd);
      assert.equal(dirname(archive), join(root, '.astro'));
      assert.match(basename(archive), /^baseline-[a-zA-Z0-9]{6}$/);
      assert.equal(options.cwd, join(archive, 'source'));
      assert.deepEqual(args, [astro, 'build', '--silent']);
      const fd = openSync(join(archive, 'source.tar'), 'r');
      let commit;
      try {
        commit = execFileSync('git', ['get-tar-commit-id'], {
          stdio: [fd, 'pipe', 'pipe'], encoding: 'utf8',
        }).trim();
      } finally {
        closeSync(fd);
      }
      if (commit === prior) args = ['--import', import.meta.url + '?prior', ...args];
      else assert.equal(commit, '6c5aac53556ba6b35e97ed3e165a29571f1f7e87');
    }
    return execFileSync(bin, args, options);
  };
  syncBuiltinESMExports();
} else if (isMainThread && import.meta.url.endsWith('?prior')) {
  assert.deepEqual(process.argv.slice(1), [astro, 'build', '--silent']);
  const instant = '2026-12-23T19:24:31.000Z';
  globalThis.Date = new Proxy(Date, {
    construct(target, args, receiver) {
      return Reflect.construct(target, args.length ? args : [instant], receiver);
    },
  });
  assert.equal(new Date().toISOString(), instant);
  writeFileSync(join(import.meta.dirname, 'retained-clock.used'), prior, { flag: 'wx' });
}
`, { flag: 'wx' });
}

const build = flags => {
  if (mode === 'retained') {
    npm(['run', 'build'], { ...flags, NODE_OPTIONS: '--import=' + pathToFileURL(preload).href });
    // Require exactly one verified prior compiler per variant, even in 2026.
    assert.equal(readFileSync(receipt, 'utf8'), versions.c9);
    rmSync(receipt);
  } else {
    npm(['run', 'build'], flags);
  }
  assert.equal(JSON.parse(read('dist/build-manifest.json')).gitCommit, revision);
};
try {
  execFileSync('git', ['clone', '--quiet', '--local', '--shared', '--no-checkout',
    '--config', 'core.autocrlf=false', '--config', 'core.longpaths=true', process.cwd(), cwd], { env });
  git('checkout', '--quiet', '--detach', revision);
  assert.equal(git('rev-parse', 'HEAD'), revision);
  assert.equal(createHash('sha256').update(read('package-lock.json')).digest('hex'), locked);
  assert.deepEqual(suites, mode === 'c9' ? ['tests/c9/release.test.mjs']
    : mode === 'consent' ? ['tests/c9consent/offline.py'] : [
    'tests/api/release-manifest.mjs', 'tests/api/asset-continuity.mjs', 'tests/api/contact-monitors.mjs',
    'tests/api/turnstile-boundary.mjs',
  ]);
  for (const suite of suites) assert(read(suite).equals(readFileSync(suite)), 'historical test changed');
  for (const name of ['user', 'global']) {
    const file = join(scratch, name + '.npmrc');
    writeFileSync(file, '', { flag: 'wx' });
    env['npm_config_' + name + 'config'] = file;
  }
  npm(['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund']);
  assert.equal(createHash('sha256').update(read('package-lock.json')).digest('hex'), locked);
  const counts = {};
  if (mode === 'c9') {
    build({});
    counts.c9 = test(suites[0]);
    assert.equal(counts.c9, 2);
  } else if (mode === 'consent') {
    build({ HFLA_CPF_PRODUCTION_GOOGLE: 'approved' });
    const report = JSON.parse(run('python', ['-B', suites[0]]));
    assert(report.ok && report.cases.every(c => c.phase === 'passed'));
    counts.consent = report.cases.length;
    assert.equal(counts.consent, 12);
  } else if (mode === 'retained') {
    prepareRetainedClock();
    const [manifest, continuity, monitors, widget] = suites;
    const keyed = { HFLA_INTAKE_V2_ENABLED: 'true', PUBLIC_TURNSTILE_SITE_KEY: 'test-qualification' };
    const consent = { ...keyed, HFLA_CPF_PRODUCTION_GOOGLE: 'approved' };
    const pre = join(scratch, 'pre'), v1 = join(scratch, 'v1');
    for (const [name, flags] of Object.entries({
      pre: { HFLA_PRE_CARRIER: '1' }, v1: {}, v2: { HFLA_INTAKE_V2_ENABLED: 'true', HFLA_LOCAL_DEMO: '1' },
      keyed, previous: { ...consent, HFLA_QUOTE_UI: 'previous' }, current: consent,
      pages: { CF_PAGES: '1', CF_PAGES_BRANCH: 'event-platform/p66-stage-1' },
    })) {
      build(flags);
      counts[name] = test(manifest, flags);
      if (name === 'v2') counts.continuity = test(continuity, { PRE_DIST: pre, V1_DIST: v1 });
      if (name === 'keyed') counts.widget = checkTap(node(['--experimental-vm-modules', '--test',
        '--test-reporter=tap', widget], { V1_DIST: v1 }), 1);
      if (name === 'previous' || name === 'current') counts[name + 'Monitors'] = test(monitors, flags);
      if (name === 'pre' || name === 'v1') renameSync(join(cwd, 'dist'), join(scratch, name));
    }
  }
  assert.equal(git('status', '--porcelain'), '');
  console.log(JSON.stringify({ revision, lock: locked, counts }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
