import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { browserDiagnostics } from '../../scripts/release-diagnostics.mjs';

test('native Python failures keep only the case, exception category and source lines', () => {
  const out = [
    'PASS 0 retry',
    "FAIL (0, 'reload', 'Error', [246, 126, 29])",
    "FAIL (0, 'stale-choice', 'TimeoutError', [246, 173, 30])",
  ].join('\n');
  assert.deepEqual(browserDiagnostics('recovery-webkit', out, ''), [
    { scenario: 'reload', type: 'Error', lines: [246, 126, 29] },
    { scenario: 'stale-choice', type: 'TimeoutError', lines: [246, 173, 30] },
  ]);
});

test('guarded WebKit and Chromium reports recognize reviewed cases only', () => {
  const out = [
    'FAIL 0 no-storage AssertionError [228]',
    'FAIL 0 blocked-session UnknownPrivateException []',
    'FAIL 1 retry Error [10]',
    'FAIL 0 unknown Error [10]',
    'FAIL 0 race Error [10] trailing',
  ].join('\r\n');
  for (const id of ['recovery', 'recovery-webkit']) {
    assert.deepEqual(browserDiagnostics(id, out, ''), [
      { scenario: 'no-storage', type: 'AssertionError', lines: [228] },
      { scenario: 'blocked-session', type: 'other', lines: [] },
    ]);
  }
});

test('mobile failures identify the native frame and reviewed pixel error categories', () => {
  const out = [
    'chromium-home-1x-100 dark pixels 14 logo colors 424 []',
    "webkit-hire-2x-200 dark pixels 2100 logo colors 123 [ 'black corner', 'missing logo' ]",
    "webkit-contact-1x-100 dark pixels 70 logo colors 124 [ 'console', 'runtime' ]",
  ].join('\n');
  assert.deepEqual(browserDiagnostics('mobile-pixels', out, ''), [
    { frames: { chromium: 1, webkit: 2 }, lines: [] },
    { frame: 'webkit-hire-2x-200', dark: 2100, color: 123, errors: ['black corner', 'missing logo'] },
    { frame: 'webkit-contact-1x-100', dark: 70, color: 124, errors: ['console', 'runtime'] },
  ]);
});

test('an early capture failure preserves progress and only the harness line numbers', () => {
  const err = [
    '    at capture (file:///home/runner/private/tests/api/mobile-header-pixels.mjs:28:26)',
    '    at inspect (file:///C:/private/tests/api/mobile-header-pixels.mjs:75:23)',
    '    at inspect (file:///C:/private/tests/api/other.mjs:99:15)',
    'file:///C:/private/tests/api/mobile-header-pixels.mjs:75',
  ].join('\r\n');
  const frame = 'chromium-home-1x-100 dark pixels 0 logo colors 400 []\n';
  assert.deepEqual(browserDiagnostics('mobile-pixels', frame.repeat(2), err), [
    { frames: { chromium: 1, webkit: 0 }, lines: [28, 75] },
  ]);
});

test('untrusted and excessive output cannot expose browser data or expand the report', () => {
  const secret = 'private@example.test';
  const unsafe = [
    'FAIL isolated ' + secret,
    'not ok 1 - TEST_VALUE',
    "FAIL (0, 'retry', 'Error', [246]) https://fixture.invalid/private",
    'FAIL 0 tabs Error [999999]',
    "webkit-other-1x-100 dark pixels 5 logo colors 30 [ 'runtime' ]",
    "webkit-home-1x-100 dark pixels 6 logo colors 30 [ '" + secret + "' ]",
    "webkit-hire-2x-200 dark pixels 99999999 logo colors 0 [ 'console' ]",
    '::error::' + secret,
  ].join('\n');
  assert.deepEqual(browserDiagnostics('recovery-webkit', unsafe, unsafe), []);
  const pixels = browserDiagnostics('mobile-pixels', unsafe, unsafe);
  assert.deepEqual(pixels, [
    { frames: { chromium: 0, webkit: 1 }, lines: [] },
    { frame: 'webkit-home-1x-100', dark: 6, color: 30, errors: ['other'] },
  ]);
  assert(browserDiagnostics('recovery', 'FAIL 0 retry Error [29]\n'.repeat(5000), '').length <= 10);
  assert.deepEqual(browserDiagnostics('recovery', null, null), []);
  assert.equal(browserDiagnostics('other', unsafe, unsafe), undefined);
});

test('the release runner confines diagnostics to its failure path and installs both browser engines', () => {
  const runner = readFileSync('scripts/verify-release.mjs', 'utf8');
  const failure = runner.indexOf('} catch (error) {');
  assert(failure > runner.indexOf('checkChild(result);') && failure > runner.indexOf('proof?.(stdout)'));
  assert(runner.indexOf('browserDiagnostics(id, stdout, stderr)') > failure);
  assert(runner.includes('record.diagnostics = browser ?? safeDiagnostic(stdout, stderr);'));
  const workflow = readFileSync('.github/workflows/verify-release.yml', 'utf8');
  assert(workflow.includes('python -m pip install --only-binary=:all: playwright==1.66.1\n'));
  assert(workflow.includes('python -m playwright install --with-deps chromium webkit'));
});
