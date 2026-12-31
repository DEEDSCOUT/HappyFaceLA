import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Only run copies with synthetic destinations. The stand-in CLI records the
// first read and returns zero cases, so even an approved run stops before edits.
function fixture(t, extension) {
  const dir = mkdtempSync(join(tmpdir(), 'cr2b-offline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = 'repair.' + extension;
  const source = new URL('../../scripts/cr2b_evidence_repair_2026-05-29.' + extension, import.meta.url);
  const node = extension === 'mjs';
  const settings = node
    ? ['const spreadsheetId', 'const runJs', 'const credentialFile', 'const summaryPath']
    : ['$spreadsheetId', '$gwsRunJs', '$env:GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE', '$outPath'];
  let copy = readFileSync(source, 'utf8');
  for (const [index, value] of ['fixture-id', './fake-cli.mjs', 'fixture-only', './summary.json'].entries()) {
    const prefix = settings[index] + " = '";
    const start = copy.indexOf(prefix);
    assert.ok(start >= 0 && start === copy.lastIndexOf(prefix), 'Expected one ' + settings[index]);
    const end = copy.indexOf("'", start + prefix.length);
    assert.ok(end > start);
    copy = copy.slice(0, start + prefix.length) + value + copy.slice(end);
  }
  writeFileSync(join(dir, script), copy);
  writeFileSync(join(dir, 'fake-cli.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    "appendFileSync('calls.txt', process.argv[5] + '\\n');",
    "console.log(JSON.stringify({ values: [] }));"
  ].join('\n'));
  const initial = readdirSync(dir);
  return (args, expected) => {
    const [bin, ...cmd] = node ? [process.execPath] : ['pwsh', '-NoProfile', '-NonInteractive', '-File'];
    const { status, stdout, stderr, error } = spawnSync(bin, [...cmd, script, ...args], {
      cwd: dir, encoding: 'utf8', timeout: 10000, windowsHide: true,
      env: { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SystemRoot: process.env.SystemRoot,
        TEMP: dir, TMP: dir,
        GOOGLE_WORKSPACE_CLI_CREDENTIALS_FILE: 'unused', NO_COLOR: '1' }
    });
    assert.ifError(error);
    assert.notEqual(status, null);
    assert.equal(status === 0, expected === 'preview', args.join(' '));
    if (expected === 'approved') {
      assert.match(stderr, /Expected 72 rows/);
      assert.equal(readFileSync(join(dir, 'calls.txt'), 'utf8'), 'get\n');
    } else {
      assert.deepEqual(readdirSync(dir), initial, 'Unexpected CLI call or file write');
      if (expected === 'rejected') assert.match(stderr, /Invalid arguments/);
    }
    return stdout;
  };
}

for (const extension of ['mjs', 'ps1']) {
  test(extension + ' defaults to an offline plan with all write destinations', (t) => {
    const run = fixture(t, extension);
    const plan = run([], 'preview');
    assert.equal(plan, run(['--dry-run'], 'preview'));
    assert.match(plan, /DRY-RUN/);
    assert.match(plan, extension === 'mjs' ? /W6:W17, Y8, Y9 and W19/ : /W6:Y19/);
    for (const item of ['S2:AN73', 'C61:C67', 'baseline', 'summary.json', '--apply --owner-approved']) {
      assert.ok(plan.includes(item), item);
    }
    assert.doesNotMatch(plan, /fixture-id|fixture-only/);
  });

  test(extension + ' rejects partial, malformed and conflicting approval before any I/O', (t) => {
    const run = fixture(t, extension);
    for (const args of [
      ['--apply'], ['--owner-approved'], ['--apply', '--apply'],
      ['--apply', '--owner-approved=false'], ['--apply', '--owner'],
      ['--apply', '--OWNER-APPROVED'], ['--apply', '--owner-approved', '--dry-run'],
      ['--apply', '--owner-approved', '--extra']
    ]) run(args, 'rejected');
  });

  for (const args of [['--apply', '--owner-approved'], ['--owner-approved', '--apply']]) {
    test(extension + ' reaches only a synthetic input read with ' + args.join(' '), (t) => {
      fixture(t, extension)(args, 'approved');
    });
  }
}
