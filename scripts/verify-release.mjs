import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { browserDiagnostics } from './release-diagnostics.mjs';
import {
  checkChild, checkIdentity, checkScanner, checkOsv, publicPackages, childEnvironment, releasePlan,
} from './verify-release-checks.mjs';

const root = resolve(import.meta.dirname, '..');
process.chdir(root);
const environment = childEnvironment(process.env);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', env: environment }).trim();
const identity = () => ({
  head: git('rev-parse', '--verify', 'HEAD'),
  tree: git('rev-parse', 'HEAD^{tree}'),
  status: git('status', '--porcelain=v1', '--untracked-files=all'),
});
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const scanner = 'scripts/scan-outcome-measurement-slice1-security.mjs';
const scannerDigest = Buffer.from('Gwdas3RywoSaRThgtII8uYE3VmAQECWPorUrl5YA9vE=', 'base64').toString('hex');
const start = identity();
const verifyCheckout = () => {
  checkIdentity(start, identity(), process.env);
  assert.equal(digest(readFileSync(scanner)), scannerDigest, 'measurement scanner changed');
};
verifyCheckout();
assert(process.env.npm_execpath, 'run via npm run verify:release');
assert(!Object.hasOwn(process.env, 'CF_PAGES'), 'use npm run build on Pages');
assert.equal(git('rev-parse', '--is-shallow-repository'), 'false', 'full history required');
git('merge-base', '--is-ancestor', 'origin/main', start.head);
// A build may load local configuration automatically. Refuse these paths
// without opening their contents or inheriting the calling shell's credentials.
for (const suffix of ['', '.local', '.production', '.production.local', '.development', '.development.local']) {
  for (const name of ['.env', '.dev.vars']) {
    assert(!existsSync(name + suffix), 'use an isolated checkout without local environment files');
  }
}
console.log(JSON.stringify({ event: 'verify-release', head: start.head, tree: start.tree, scannerDigest }));

const results = new Map();
const catalog = '.astro/release-manifest.mjs';
mkdirSync('.astro', { recursive: true });
assert(!lstatSync('.astro').isSymbolicLink());
const scratch = mkdtempSync(resolve('.astro', 'verify-'));
const saved = id => join(scratch, id);
const move = (from, to) => {
  if (existsSync(from)) {
    assert(!lstatSync(from).isSymbolicLink() && !existsSync(to), 'unexpected build output');
    renameSync(from, to);
  }
};
// Each build owns its dist and private catalog. Preserve the incoming pair
// until success and never leave the last demo or synthetic widget build active.
function park(id) {
  move('dist', saved(id));
  move(catalog, saved(id + '.mjs'));
}
function restore(id) {
  move(saved(id), 'dist');
  move(saved(id + '.mjs'), catalog);
}

function safeDiagnostic(stdout, stderr) {
  // No request bodies, browser URLs, environment dumps or raw scanner records.
  return (stdout + '\n' + stderr).split(/\r?\n/).filter(line =>
    /^(not ok \d+ - |FAIL (?:isolated|local V2|gallery \/images\/gallery\/face-painting\/[\w.-]+\.webp$|[\w-]+ [\w-]+ line \d+$)|(?:src|functions|scripts)\/.+\(\d+,\d+\): error TS\d+)/.test(line)
    && !line.includes('://') && !line.includes('@')).slice(0, 8).map(s => s.slice(0, 150));
}

function execute(step) {
  const { id, tool, args, variant, needs, env, proof } = step;
  const command = [tool, ...args];
  const record = { id, command, env, status: 'FAIL' };
  const required = variant && id !== variant ? [variant, ...needs] : needs;
  if (required.some(key => results.get(key)?.status !== 'PASS')) {
    return { ...record, status: 'BLOCKED', required };
  }
  const childEnv = { ...environment, COMMIT_SHA: start.head, ...env };
  if (id.startsWith('original-')) childEnv.npm_execpath = process.env.npm_execpath;
  if (env.CF_PAGES === '1') childEnv.CF_PAGES_COMMIT_SHA = start.head;
  if (needs.includes('v1')) childEnv.V1_DIST = saved('v1');
  const argv = args.map(arg => ['<mobile-v2>', '<mobile-check>', '<mobile-entry>', '<mobile-pixels>'].includes(arg) ? saved(arg.slice(1, -1)) : arg);
  let executable = tool;
  if (tool === 'node' || tool === 'npm') executable = process.execPath;
  if (tool === 'npm') argv.unshift(process.env.npm_execpath, '--silent');
  if (id === 'worker') argv[argv.length - 1] = saved('worker.js');
  const expected = id === 'dependencies' ? publicPackages(JSON.parse(readFileSync('package-lock.json', 'utf8'))) : undefined;
  console.log('RUN', id, command.join(' '));
  const result = spawnSync(executable, argv, {
    cwd: root, env: childEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    shell: false, windowsHide: true, timeout: id === 'original-retained' ? 2_700_000 : 900_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const { stdout = '', stderr = '' } = result;
  record.exit = result.status;
  record.signal = result.signal;
  record.outputSha256 = digest(JSON.stringify([stdout, stderr]));
  try {
    if (id === 'dependencies' && [0, 1].includes(result.status)) {
      const report = JSON.parse(stdout);
      const packages = report.results.flatMap(source => source.packages);
      record.packages = packages.length;
      record.affected = packages.filter(pkg => pkg.vulnerabilities?.length).map(pkg => ({
        name: pkg.package.name, version: pkg.package.version, findings: pkg.vulnerabilities.length,
      }));
      checkOsv(report, expected);
    }
    if (id === 'scanner' && [0, 1].includes(result.status)) {
      const report = JSON.parse(stdout);
      record.findings = report.prohibited_findings;
      record.scanned = report.files_scanned;
      record.inputSha256 = report.scan_input_sha256;
      checkScanner(report, start, scannerDigest);
    }
    checkChild(result);
    if (id.startsWith('original-')) {
      const history = JSON.parse(stdout);
      assert(history.revision && history.lock && Object.keys(history.counts).length > 0);
      record.historical = history;
    }
    if (id === variant) {
      const manifest = JSON.parse(readFileSync('dist/build-manifest.json', 'utf8'));
      assert.equal(manifest.gitCommit, start.head);
      assert.equal(digest(readFileSync('dist/index.html')), manifest.homepageHtmlSha256);
      record.builtSha = manifest.gitCommit;
    }
    if (id === 'worker') assert(lstatSync(saved('worker.js')).size > 0);
    const count = proof?.(stdout);
    if (id === 'legacy-browser' || id === 'current-browser') record.browserCases = { chromium: 4, webkit: 4 };
    if (typeof count === 'number') record.tests = count;
    record.status = 'PASS';
  } catch (error) {
    const browser = browserDiagnostics(id, stdout, stderr);
    record.error = result.error?.code ?? (result.status ? 'nonzero child exit'
      : browser ? 'incomplete browser proof' : error.message.split('\n')[0].slice(0, 100));
    record.diagnostics = browser ?? safeDiagnostic(stdout, stderr);
  }
  return record;
}

const steps = releasePlan();
let active = 'incoming';
let success = false;
try {
  for (const step of steps) {
    if (step.id === step.variant) {
      verifyCheckout();
      park(active);
      active = step.variant;
    }
    const result = execute(step);
    results.set(step.id, result);
    console.log(JSON.stringify(result));
  }
  verifyCheckout();
  const failed = [...results.values()].filter(item => item.status !== 'PASS').map(item => item.id);
  success = results.size === steps.length && !failed.length;
  console.log(JSON.stringify({ head: start.head, tree: start.tree, steps: steps.length, failed }));
  if (!success) process.exitCode = 1;
} finally {
  if (active !== 'incoming') {
    park(active);
    restore(success ? 'v1' : 'incoming');
  }
  rmSync(scratch, { recursive: true, force: true });
}
