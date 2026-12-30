import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { lintSource } from './verify-release-checks.mjs';

const tracked = execFileSync('git', ['ls-files', '-z', '--', 'astro.config.mjs', 'functions', 'src', 'tests', 'scripts'],
  { encoding: 'utf8' }).split('\0');
const mode = process.argv[2];
if (mode === 'lint') {
  const files = tracked.filter(path => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(path));
  assert(files.length > 0);
  for (const file of files) lintSource(file, readFileSync(file, 'utf8'));
  console.log('Lint passed for', files.length, 'tracked source and test files');
} else {
  assert.equal(mode, 'typecheck');
  const files = tracked.filter(path => /^(src|functions)\/.*\.tsx?$/.test(path));
  assert(files.includes('functions/api/lead.ts') && files.includes('functions/api/quote-request.ts'));
  // The webhook consumes the freshly generated dist/build-manifest.json.
  execFileSync(process.execPath, [
    'node_modules/typescript/bin/tsc', '--noEmit', '--strict', '--skipLibCheck', '--ignoreConfig',
    '--allowImportingTsExtensions', '--allowJs', '--resolveJsonModule', '--moduleResolution', 'Bundler',
    '--module', 'ESNext', '--target', 'ES2022', '--lib', 'ES2022,DOM,DOM.Iterable', ...files,
  ], { stdio: 'inherit' });
  console.log('Typecheck passed for', files.length, 'TypeScript entry points');
}
