import assert from 'node:assert/strict';
import child from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { projectPeer } from '../../scripts/guarded-interface.mjs';

const root = process.cwd();
const execute = child.execFileSync;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const patch = readFileSync('scripts/guarded-interface.patch');
const reviewed = {
  'src/components/intake/IntakeV2.astro': Buffer.from('HPlOSyJy79Ccedexgj/NY4u0kml5yvsLQFUyeHI+KF8=', 'base64').toString('hex'),
  'src/components/intake/intake-v2.css': Buffer.from('mBX+rMXHKUXsVWC1Qp0AGD0Zf+lea467gAAtmvzmszA=', 'base64').toString('hex'),
  'src/layouts/BaseLayout.astro': Buffer.from('TLJS9C20AaCR/mqY8aiwmeCTWuXuARTKCllLOnxXxt8=', 'base64').toString('hex'),
  'src/styles/global.css': Buffer.from('851aKD+pQ0imFJChE6lWoJ+zRYL60oQ+Z6DFz9uOv4c=', 'base64').toString('hex'),
};
const tracked = [...Object.keys(reviewed), 'package-lock.json', 'src/components/intake/mount.ts',
  'src/components/intake/recovery.ts', 'scripts/compile-csp.mjs', 'public/_headers', 'extra file.txt'].sort();
const inventory = dir => Object.fromEntries(tracked.map(name => [name, sha(readFileSync(join(dir, name)))]));

// Keep a real, tiny index. Never touch the checkout's index, user config or remote.
function fixture(t) {
  const astro = join(root, '.astro');
  mkdirSync(astro, { recursive: true });
  assert(lstatSync(astro).isDirectory());
  const dir = mkdtempSync(join(astro, 'peer-test-'));
  const original = process.env;
  t.after(() => {
    child.execFileSync = execute;
    syncBuiltinESMExports();
    process.env = original;
    process.chdir(root);
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  process.env = {
    PATH: original.PATH, ...process.platform === 'win32' && { SYSTEMROOT: original.SYSTEMROOT },
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
  };
  execute('git', ['init', '--quiet', '--template='], { windowsHide: true });
  for (const name of tracked) {
    mkdirSync(dirname(name), { recursive: true });
    if (name === 'extra file.txt') writeFileSync(name, 'unchanged\n');
    else copyFileSync(join(root, name), name);
  }
  execute('git', ['-c', 'core.autocrlf=false', 'add', '--', ...tracked], { windowsHide: true });
  writeFileSync('untracked.txt', 'must stay outside peer');
  return () => mkdtempSync(join(dir, 'run-'));
}

function intercept(fn) {
  child.execFileSync = fn;
  syncBuiltinESMExports();
}

test('older Git accepts every command and denies transport even without lazy-fetch support', t => {
  const scratch = fixture(t)();
  Object.assign(process.env, {
    GIT_INDEX_FILE: 'unrelated-index', GIT_DIR: 'unrelated-repo', GIT_WORK_TREE: 'wrong-tree',
    GIT_CEILING_DIRECTORIES: 'wrong-ceiling', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.allow',
    GIT_CONFIG_VALUE_0: 'always', GIT_CONFIG_GLOBAL: 'wrong-config', GIT_CONFIG_NOSYSTEM: '0',
    GIT_ALLOW_PROTOCOL: 'https:file', GIT_NO_LAZY_FETCH: '0', GIT_TERMINAL_PROMPT: '1',
    GIT_ASKPASS: 'wrong-helper', SSH_ASKPASS: 'wrong-helper', GITHUB_TOKEN: 'fixture',
  });
  const calls = [];
  intercept((cmd, args, options) => {
    assert.equal(cmd, 'git');
    if (args.includes('--no-lazy-fetch')) {
      throw Object.assign(Error('unknown option: --no-lazy-fetch (exit 129)'), { status: 129 });
    }
    const { env, cwd, input } = options;
    assert(args.includes('--no-replace-objects') && args.includes('core.autocrlf=false'));
    assert.equal(env.GIT_ALLOW_PROTOCOL, '');
    assert.equal(env.GIT_NO_LAZY_FETCH, '1');
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null');
    for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT',
      'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0', 'GIT_ASKPASS', 'SSH_ASKPASS', 'GITHUB_TOKEN']) {
      assert(!Object.hasOwn(env, key), key);
    }
    const applying = args.includes('apply');
    assert.equal(env.GIT_CEILING_DIRECTORIES, applying ? resolve(scratch) : undefined);
    assert.equal(cwd, applying ? join(scratch, 'peer') : undefined);
    if (applying) assert(input.equals(patch));
    const start = args.indexOf(applying ? 'apply' : 'ls-files');
    assert(start >= 0);
    calls.push(args.slice(start));
    // Old Git ignores GIT_NO_LAZY_FETCH. Verify transport denial independently
    // against a local path only, then actually run the builder's command.
    const legacy = { ...env, LC_ALL: 'C' };
    delete legacy.GIT_NO_LAZY_FETCH;
    const denied = child.spawnSync('git', ['ls-remote', '--', process.cwd()],
      { env: legacy, cwd, windowsHide: true, encoding: 'utf8' });
    assert.equal(denied.status, 128);
    assert.match(denied.stderr, /transport 'file' not allowed/);
    return execute(cmd, args, { ...options, env: legacy });
  });
  const source = inventory('.');
  assert.deepEqual(inventory(projectPeer(scratch)), { ...source, ...reviewed });
  assert.deepEqual(calls, [['ls-files', '-z'], ['apply', '--whitespace=error-all', '--check', '-'],
    ['apply', '--whitespace=error-all', '-']]);
  assert.deepEqual(inventory('.'), source);
});

test('native Git produces the exact reviewed peer and reverses without losing tracked files', t => {
  const scratch = fixture(t);
  assert.equal(sha(patch), '753fe6bf1e30a2c8b1f2d9a0814d8c324024a41355d1f09bc32a149b638fa759');
  const source = inventory('.');
  for (const expected of [{ ...source, ...reviewed }, source]) {
    const before = inventory('.');
    const peer = projectPeer(scratch());
    const names = readdirSync(peer, { recursive: true }).filter(name => lstatSync(join(peer, name)).isFile());
    assert.deepEqual(names.map(name => name.replaceAll('\\', '/')).sort(), tracked);
    assert.deepEqual(inventory(peer), expected);
    assert.deepEqual(inventory('.'), before);
    for (const name of Object.keys(reviewed)) copyFileSync(join(peer, name), name);
  }
});

test('Git errors stop at the failing command without a retry or an unchecked apply', t => {
  const scratch = fixture(t);
  const before = inventory('.');
  for (const failAt of [1, 2, 3]) {
    let calls = 0;
    const failure = Object.assign(Error('fixture Git error'), { status: 129 });
    intercept((...args) => {
      if (++calls === failAt) throw failure;
      return execute(...args);
    });
    const dir = scratch();
    assert.throws(() => projectPeer(dir), err => err === failure);
    assert.equal(calls, failAt);
    assert.deepEqual(inventory('.'), before);
    if (failAt > 1) assert.deepEqual(inventory(join(dir, 'peer')), before);
  }
});

test('an altered patch is rejected before Git can touch the index or peer', async t => {
  const scratch = fixture(t);
  copyFileSync(join(root, 'scripts/guarded-interface.mjs'), 'guarded-interface.mjs');
  writeFileSync('guarded-interface.patch', Buffer.concat([patch, Buffer.from('\n')]));
  const altered = await import(pathToFileURL(resolve('guarded-interface.mjs')).href);
  intercept(() => assert.fail('unexpected Git call'));
  assert.throws(() => altered.projectPeer(scratch()), /Unreviewed presentation patch/);
});
