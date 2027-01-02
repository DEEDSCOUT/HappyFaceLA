#!/usr/bin/env node

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const SLICE1_BASELINE = '1a51ee9b43aa9a91ab76f07cc05e25a573b378d2';
const SCANNER_PATH = fileURLToPath(import.meta.url);
const ANALYTICS_MARKERS = [
  `data${'Layer'}`,
  `g${'tag'}`,
  `google${'tagmanager'}`,
  `google-${'analytics'}`,
];

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function git(root, args) {
  const output = execFileSync('git', ['--literal-pathspecs',...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return args.includes('-z') ? output : output.trimEnd();
}

function candidateFiles(root) {
  // NUL-separated names avoid quoted Unicode and split filename errors.
  const names = (args) => git(root, [...args, '-z', '--']).split('\0').filter(Boolean);
  const diff = ['diff', '--no-renames', '--name-only', SLICE1_BASELINE];
  const deleted = new Set(names([...diff, '--diff-filter=D']));
  const changed = names(diff);
  const untracked = names(['ls-files', '--others', '--exclude-standard']);
  return { files: [...new Set([...changed,...untracked])].sort(), deleted };
}

function addedLinesFor(root, file, deleted) {
  // A confirmed deletion contributes no added lines. If a file exists at the
  // same path (e.g. staged deletion + untracked replacement), still scan it.
  if (deleted.has(file) && !existsSync(resolve(root,file))) return [];
  const tracked = git(root, ['ls-files', '-z', '--', file]);
  if (!tracked) return readFileSync(resolve(root, file), 'utf8').split(/\r?\n/);
  const diff = git(root, ['diff','--no-renames','--no-ext-diff','--unified=0',SLICE1_BASELINE,'--',file]);
  const lines = diff.split(/\r?\n/);
  const start = lines.findIndex(line => line.startsWith('@@ '));
  if (start === -1) return [];
  return lines.slice(start).filter(line=>line.startsWith('+')).map(line=>line.slice(1));
}

function canonicalJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

// Reviewed local exceptions. Stamp binds path, complete file bytes and the
// ordered pairs of rule and matching added line. Neither path nor rule alone
// admits anything. Raw findings remain in the report without values.
const reviewed = new Map(Object.entries({
  "scripts/retained-bridge.mjs": [
    "verified release inventory checksum",
    1,
    "RrAx3LGLEs2lZlATMt8vJES+DdUAEGQ1uSRvpfNNugo="
  ],
  "tests/api/asset-continuity.mjs": [
    "verified release inventory checksum",
    1,
    "jR4ieTPQQIeO/SGswCo3gPICqEegcfnfL7vcHieB7uU="
  ],
  "scripts/intake-assets.json": [
    "verified static asset checksum",
    1,
    "8jcYoDdyCQgTeahSYBrteiPgAEuAD5lHFcySTe3SjcY="
  ],
  "scripts/retained-assets.json": [
    "asset checksum",
    12,
    "zW0nMdg2AP/UCKcTaPmZjSxOEF8r2Ap8hZ0tyPqAhN4="
  ],
  "src/lib/quote-request/delivery.ts": [
    "public SMS contact",
    1,
    "EyB8f4s+BXaFeY7yviE7kZQ3D1pd8P49Fm6Zq3ILnLU="
  ],
  "src/measurement/consent.js": [
    "approved campaign ID",
    1,
    "x2LvdCrHxYOERlp8aE0kVXwsSpX1fa25lXjj8RJVCms="
  ],
  "src/measurement/google-transport.js": [
    "approved Ads destination ID and tag host consent check",
    2,
    "P7NZWIjQfJm6pr4O1To5mp1ycaP0njvpkKrwLF3rIuY="
  ],
  "tests/api/intake-v2.mjs": [
    "literal redaction fixture",
    1,
    "hzEO0dPXBjpysj7LTCPJMrbxSfq88VOMsWuON7D0CIs="
  ],
  "tests/api/text-actions.mjs": [
    "public SMS contact",
    2,
    "65tTkkEZxm3GfxqqL9Q7MsA5Dmac+3s1thrNoVpXqjw="
  ],
  "tests/api/turnstile-boundary.mjs": [
    "CSP expectation test",
    2,
    "zVn6k4moUHTdBngyAO3JcQ9S2NT28fFnw4Cy1wPa4Ac="
  ],
  "tests/api/v2-conversion.py": [
    "public SMS contact",
    1,
    "DDcjcnRqLmk1rCQ5zMRlToWx0LLO/lgBXKm3vxAO1/o="
  ],
  "tests/api/v2-mobile-layout.py": [
    "public SMS contact",
    4,
    "fLvc7qNh6o9Qx/7KgsB9ZbwFyS+4alD4J7wRdtGd47g="
  ],
  "tests/c9-transport/consent.mjs": [
    "approved campaign ID",
    2,
    "NKdJNzgMV9gImpAhCRFnuqNNw/XM/fklOqMmn6nkrUM="
  ],
  "tests/c9-transport/measurement-policy-fixture.mjs": [
    "approved Ads destination ID in the offline policy fixture",
    1,
    "vrhEtXxVb+mod0shqjpi+WGZVfBZ+V5lZv9+dhwTn/4="
  ],
  "tests/c9consent/option_a.py": [
    "approved Ads destination ID in the offline browser test",
    1,
    "v0131ST441FRFEso1xyzRsnX4/RI1HIWoq6cQH3dTKY="
  ],
  "tests/c9consent/production.py": [
    "approved Ads destination ID and tag host in offline CSP expectations",
    2,
    "XEY2K2zKHe5DJzh0QRqKcCIND5CcCYVYHn9H9ZSnjZ4="
  ],
  "tests/private-attribution.mjs": [
    "literal redaction fixture",
    1,
    "vahiOZJLV3Y/t2k5mLYe2RZ1qe67+F4NWWSpNEMc7qQ="
  ],
  "tests/security/preserve-policy.mjs": [
    "approved tag host in the production CSP expectation",
    1,
    "p2SaN6gmxpJdDDH9h+KXOIv0bEwtfgjGR5HrFpO5K58="
  ]
}));
const reviewable = new Set(['non_fixture_phone_literal','non_synthetic_click_id_literal','unauthorized_analytics_addition']);

function reviewedReason(root, file, lines, hits) {
  if (!reviewed.has(file) || !hits.every(hit=>reviewable.has(hit.rule))) return null;
  const [reason,count,stamp] = reviewed.get(file);
  if (count!==hits.length) return null;
  const bytes = sha256(readFileSync(resolve(root,file)));
  const matches = hits.map(hit=>[hit.rule,lines[hit.line-1]]);
  const current = createHash('sha256').update(JSON.stringify([file,bytes,matches])).digest('base64');
  return current===stamp ? reason : null;
}

export function scanOutcomeMeasurementSecurity({
  root = ROOT,
  additionalSources = {},
} = {}) {
  const {files,deleted} = candidateFiles(root);
  const raw = [];
  const reviewedMatches = new Map();
  const scannedInputs = [];

  function finding(rule, file, lineNumber) {
    raw.push({ rule, file, line: lineNumber });
  }

  function scanLines(file, lines, syntheticFixture = false) {
    scannedInputs.push({ file, sha256: sha256(lines.join('\n')), lines: lines.length });
    lines.forEach((line, index) => {
      const lineNumber = index + 1;
      if (/\b(?:sk|rk)_live_[A-Za-z0-9]{12,}/.test(line)) finding('stripe_live_secret', file, lineNumber);
      if (/\bpi_[A-Za-z0-9]+_secret_[A-Za-z0-9]+/.test(line)) finding('payment_intent_client_secret', file, lineNumber);
      if (/\bAIza[0-9A-Za-z_-]{20,}/.test(line)) finding('google_api_key', file, lineNumber);
      if (/\bya29\.[0-9A-Za-z_-]{20,}/.test(line)) finding('google_oauth_token', file, lineNumber);
      if (/https:\/\/(?:hook|us\d+\.make)\.[^\s'"`]+/i.test(line)) finding('make_webhook_endpoint', file, lineNumber);
      if (/x-make-apikey\s*[:=]\s*['"][^'"]+['"]/i.test(line)) finding('make_api_key_value', file, lineNumber);
      if (/\b[A-Z0-9._%+-]+@(?!example\.test\b)[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(line)) {
        finding('non_fixture_email_literal', file, lineNumber);
      }
      // Mask only the digest in a [source path, SHA-256] pin and complete
      // UUIDs. Other checksum contexts still require byte-bound review.
      const phoneText = line
        .replace(/(\[\s*(['"])[\w./-]+\.\w+\2\s*,\s*(['"]))[a-f\d]{64}(\3\s*\])/gi, '$1$4')
        .replace(/(['"])[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\1/gi, "''");
      const phones = phoneText.match(/(?:\+?1[\s.-]*)?\(?\d{3}\)?[\s.-]*\d{3}[\s.-]*\d{4}/g);
      if (phones?.some(number => !number.includes('555'))) {
        finding('non_fixture_phone_literal', file, lineNumber);
      }
      if (ANALYTICS_MARKERS.some((marker) => line.toLowerCase().includes(marker.toLowerCase()))) {
        finding('unauthorized_analytics_addition', file, lineNumber);
      }

      for (const [, key, operator, value] of line.matchAll(/\b(gclid|gbraid|wbraid)\s*([:=])\s*['"]([^'"]+)['"]/gi)) {
        if (operator === ':' && value === key) continue; // Column-to-property mapping.
        if (syntheticFixture && key === 'gclid' && operator === ':' && value === 'SyntheticTagOnly') continue;
        if (!/^(?:TEST|NOT|SHOULD)-/i.test(value)) finding('non_synthetic_click_id_literal', file, lineNumber);
      }
    });
  }

  for (const file of files) {
    const lines = addedLinesFor(root,file,deleted);
    const start = raw.length;
    scanLines(file, lines, /^tests\/(?:[\w-]+\/)*[\w-]+-fixture\.mjs$/.test(file));
    if (start===raw.length) continue;
    const hits = raw.slice(start);
    const reason = reviewedReason(root,file,lines,hits);
    if (reason) for (const hit of hits) reviewedMatches.set(hit,reason);
  }
  // Supplemental data, even if it uses a reviewed filename, is never trusted.
  for (const [file, content] of Object.entries(additionalSources)) {
    scanLines(file, String(content).split(/\r?\n/));
  }

  const localWrangler = files.includes('wrangler.outcome-measurement.local.toml')
    ? readFileSync(resolve(root, 'wrangler.outcome-measurement.local.toml'), 'utf8')
    : '';
  if (localWrangler && !/database_id\s*=\s*"00000000-0000-0000-0000-000000000000"/.test(localWrangler)) {
    finding('non_placeholder_d1_database_id', 'wrangler.outcome-measurement.local.toml', 1);
  }

  for (const migrationPath of [
    'migrations/d1/0006_outcome_measurement_sidecar.sql',
    'migrations/outcome-measurement-slice1/0001_outcome_measurement_sidecar.sql',
  ]) {
    const migration = readFileSync(resolve(root, migrationPath), 'utf8');
    const forbiddenPiiColumns = [
      'name', 'email', 'phone', 'address', 'message', 'ip_address', 'hashed_email', 'hashed_phone',
    ];
    for (const column of forbiddenPiiColumns) {
      if (new RegExp(`^\\s*${column}\\s+`, 'mi').test(migration)) {
        finding('pii_column_in_measurement_schema', migrationPath, 1);
      }
    }
  }

  const findings = raw.filter(hit=>!reviewedMatches.has(hit));
  const head = git(root, ['rev-parse', 'HEAD']);
  const tree = git(root, ['show', '-s', '--format=%T', 'HEAD']);
  const worktreeClean = !git(root, ['status', '--porcelain=v1']);
  const scannerBytes = readFileSync(SCANNER_PATH);
  const sortedInputs = scannedInputs.sort((a, b) => a.file.localeCompare(b.file));
  return {
    ok: findings.length === 0,
    scope: 'cumulative Slice 1 additions from verified baseline',
    baseline: SLICE1_BASELINE,
    head,
    tree,
    worktree_clean: worktreeClean,
    scanner_sha256: sha256(scannerBytes),
    scan_input_sha256: sha256(canonicalJson(sortedInputs)),
    files_scanned: files.length,
    self_scanned: files.includes('scripts/scan-outcome-measurement-slice1-security.mjs'),
    deleted_inputs: [...deleted].sort(),
    raw_findings: raw,
    reviewed_findings: Array.from(reviewedMatches, ([hit, reason])=>({...hit, reason})),
    prohibited_findings: findings.length,
    findings,
    controls: {
      stripe_or_payment_secrets: findings.filter((item) => item.rule.includes('stripe') || item.rule.includes('payment_intent')).length,
      google_credentials: findings.filter((item) => item.rule.includes('google_api') || item.rule.includes('oauth')).length,
      make_endpoints_or_keys: findings.filter((item) => item.rule.includes('make_')).length,
      customer_pii_literals: findings.filter((item) => item.rule.includes('email_literal') || item.rule.includes('phone_literal')).length,
      real_click_id_literals: findings.filter((item) => item.rule === 'non_synthetic_click_id_literal').length,
      production_d1_credentials: findings.filter((item) => item.rule === 'non_placeholder_d1_database_id').length,
      unauthorized_analytics_changes: findings.filter((item) => item.rule === 'unauthorized_analytics_addition').length,
      pii_schema_columns: findings.filter((item) => item.rule === 'pii_column_in_measurement_schema').length,
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === SCANNER_PATH) {
  const result = scanOutcomeMeasurementSecurity();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}
