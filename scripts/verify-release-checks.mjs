import assert from 'node:assert/strict';
import ts from 'typescript';
import { checkEventIdentity } from './release-identity.mjs';

export function checkIdentity(start, current, env) {
  for (const key of ['head', 'tree']) {
    assert.match(start[key], /^[a-f0-9]{40}$/, 'invalid Git identity');
    assert.equal(current[key], start[key], 'revision changed during verification');
  }
  assert(!start.status && !current.status, 'verification requires a clean checkout');
  for (const key of ['CF_PAGES_COMMIT_SHA', 'COMMIT_SHA']) {
    if (Object.hasOwn(env, key)) assert.equal(env[key], current.head, key + ' does not match HEAD');
  }
  checkEventIdentity(current, env, childEnvironment(env));
}

export function checkChild(result) {
  if (result.error) throw result.error;
  assert(!result.signal && result.status === 0, 'child did not exit successfully');
}

export function checkTap(text, minimum) {
  const totals = {};
  for (const [, name, n] of text.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    assert(!Object.hasOwn(totals, name), 'duplicate TAP totals');
    totals[name] = Number(n);
  }
  assert(totals.pass >= minimum && totals.tests === totals.pass &&
    ['fail', 'cancelled', 'skipped', 'todo'].every(key => totals[key] === 0), 'incomplete TAP results');
  return totals.tests;
}

function exactTap(text, count, id) {
  const ran = checkTap(text, count);
  assert.equal(ran, count, id + ' test inventory changed');
  return ran;
}

function checkCaseLines(text, expected) {
  const results = text.split(/\r?\n/).filter(line => /^\s*(?:PASS|FAIL)\b/.test(line));
  assert.deepEqual(results.sort(), [...expected].sort(), 'missing, repeated or failed browser case');
  return expected.length;
}

function checkRecovery(text) {
  const names = ['retry', 'reload', 'tabs', 'race', 'different', 'legacy', 'expired',
    'blocked-session', 'no-storage', 'stale-choice'];
  return checkCaseLines(text, names.map(name => 'PASS 0 ' + name));
}

function checkSubmission(text, engine) {
  const expected = ['guided', 'quick', 'contact'].flatMap(form =>
    ['success', 'interrupted', 'before-send', 'late-change', 'header', 'secondary']
      .map(scenario => ['PASS', engine, form, scenario].join(' ')));
  const lines = text.trimEnd().split(/\r?\n/);
  assert.equal(lines.at(-1), expected.length + ' cases, 0 failed');
  assert.equal(lines.length, expected.length + 1);
  return checkCaseLines(text, expected);
}

function checkCatalog(text, variant) {
  const groups = text.split(/^# HFLA recovery fixtures\r?$/m);
  assert.equal(groups.length, 2, 'expected both physical test runs');
  return exactTap(groups[0], variant === 'review' ? 5 : 4, 'catalog') +
    exactTap(groups[1], 4, 'recovery fixtures');
}

export function checkBrowsers(text) {
  const lines = text.split(/\r?\n/);
  for (const engine of ['chromium', 'webkit']) {
    for (const marker of ['gclid', 'gbraid', 'wbraid', 'denied']) {
      assert.equal(lines.filter(line => line === 'PASS ' + engine + ' ' + marker).length, 1,
        'missing or repeated browser proof for ' + engine + ' ' + marker);
    }
  }
}

export function checkScanner(report, source, digest) {
  assert(report.ok === true && report.self_scanned === true && report.worktree_clean === true &&
    report.files_scanned > 0 && report.prohibited_findings === 0 &&
    report.scanner_sha256 === digest && report.head === source.head && report.tree === source.tree,
  'security scanner did not attest the complete clean revision');
}

// Verify each occurrence first. OSV indexes unique name/version pairs, including
// dependencies shipped inside another package's integrity-checked archive.
export function publicPackages(lock) {
  assert.equal(lock.lockfileVersion, 3);
  const versions = new Set();
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path) continue;
    const name = path.split('node_modules/').at(-1);
    assert(/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) && path.endsWith('node_modules/' + name) &&
      (!Object.hasOwn(pkg, 'name') || pkg.name === name) && !pkg.link &&
      typeof pkg.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(pkg.version), 'invalid package entry');
    if (pkg.inBundle === true) {
      const split = path.lastIndexOf('/node_modules/');
      const parent = lock.packages[path.slice(0, split)];
      assert(split > 0 && parent && !parent.inBundle && !Object.hasOwn(pkg,'resolved') &&
        !Object.hasOwn(pkg,'integrity') && Array.isArray(parent.bundleDependencies) &&
        parent.bundleDependencies.includes(name) && Object.hasOwn(parent.dependencies ?? {}, name),
        'missing verified parent archive for bundled package');
      // The parent has its own entry; it cannot be excluded from the checks below.
    } else {
      const registry = new URL(pkg.resolved);
      assert(registry.origin === 'https://registry.npmjs.org' && !registry.username && !registry.password &&
        !registry.search && !registry.hash &&
        decodeURIComponent(registry.pathname).startsWith('/' + name + '/-/') &&
        /^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity), 'non-public or unpinned dependency');
    }
    versions.add(name + '@' + pkg.version);
  }
  assert(versions.size > 0, 'empty lockfile');
  return [...versions];
}

export function checkOsv(report, expected) {
  assert.equal(report.results.length, 1);
  const [result] = report.results;
  assert.equal(result.source.type, 'lockfile');
  assert(expected.length > 0);
  const actual = result.packages.map(({ package: pkg, vulnerabilities, groups }) => {
    assert.equal(pkg.ecosystem, 'npm');
    assert(!vulnerabilities?.length && !groups?.length, 'dependency findings');
    return pkg.name + '@' + pkg.version;
  });
  assert.deepEqual(actual.sort(), [...expected].sort(), 'dependency coverage mismatch');
}

export function childEnvironment(input) {
  const keep = new Set(['PATH', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LOCALAPPDATA',
    'APPDATA', 'WINDIR', 'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'PROGRAMFILES',
    'PROGRAMFILES(X86)', 'PROGRAMDATA', 'HOMEPATH', 'HOMEDRIVE', 'PLAYWRIGHT_BROWSERS_PATH']);
  return {
    ...Object.fromEntries(Object.entries(input).filter(([name]) => keep.has(name.toUpperCase()))),
    CI: '1', ASTRO_TELEMETRY_DISABLED: '1', WRANGLER_SEND_METRICS: 'false',
    GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    npm_config_offline: 'true', npm_config_audit: 'false', npm_config_update_notifier: 'false',
    PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
  };
}

// Parse source without evaluation. Enforce the same syntax and focus rules
// for the release scripts, server/browser sources, and the test programs.
export function lintSource(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  assert.equal(source.parseDiagnostics.length, 0, file + ' has syntax errors');
  function walk(node) {
    const focused = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'only' && ['test', 'it', 'describe', 'suite'].includes(node.expression.expression.getText(source));
    if (focused || ts.isDebuggerStatement(node) || ts.isWithStatement(node)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      throw Error(file + ':' + (line + 1) + ' focused test, debugger or with statement');
    }
    ts.forEachChild(node, walk);
  }
  walk(source);
}

// This allowlist deliberately excludes hosted probes, manual POST utilities,
// real payment tests, and fixtures that only run as children of other tests.
export function releasePlan() {
  const steps = [];
  let variant;
  let env = {};
  const add = (id, tool, args, proof, needs = []) => {
    steps.push({ id, tool, args, proof, env, variant, needs });
  };
  const node = (id, args, proof, needs) => add(id, 'node', args, proof, needs);
  const npm = (id, command, proof) => add(id, 'npm', ['run', command], proof);
  const python = (id, args, proof) => add(id, 'python', ['-B', ...args], proof);
  const tests = (id, files, extra = [], needs) => node(id,
    ['--experimental-strip-types', ...extra, '--test', '--test-reporter=tap', ...files],
    out => checkTap(out, files.length), needs);
  const expect = pattern => out => assert.match(out, pattern, 'missing success marker');
  npm('owner', 'guard:owner-baseline', expect(/OWNER BASELINE GUARD: PASS/));
  node('stripe', ['scripts/guard-stripe-secrets.mjs'], expect(/STRIPE SECRET GUARD: PASS/));
  node('stripe-fixtures', ['tests/security/stripe-secret-guard.mjs'], expect(/STRIPE SECRET GUARD TESTS: PASS/));
  npm('lint', 'lint');
  npm('scanner', 'scan:outcome-measurement');
  tests('security', ['tests/security/verify-release.mjs', 'tests/security/verify-release-integration.mjs',
    'tests/security/measurement-review.mjs', 'tests/security/release-assets.mjs',
    'tests/security/preserve-policy.mjs', 'tests/security/release-matrix-lock.mjs', 'tests/security/active-widget-fixture.mjs',
    'tests/security/lockfile-coverage.mjs']);
  // A single empty module can appear to pass. Check all pinned independent
  // assertions and use a separate minimum for each supplemental suite.
  const exact = (id, file, count) => node(id,
    ['--experimental-strip-types', '--test', '--test-reporter=tap', file],
    out => exactTap(out, count, id));
  exact('inventory', 'tests/security/release-inventory.mjs', 6);
  exact('transition-ownership', 'tests/api/transition-ownership.mjs', 34);
  exact('cutover-cross-form', 'tests/api/cutover-cross-form.mjs', 31);
  exact('cutover-effect-recovery', 'tests/api/cutover-effect-recovery.mjs', 16);
  exact('address-clock', 'tests/api/address-clock.mjs', 14);
  exact('continuity-admission', 'tests/api/continuity-admission.mjs', 36);
  exact('miniflare-ws', 'tests/security/miniflare-ws.mjs', 1);
  exact('release-diagnostics', 'tests/security/release-diagnostics.mjs', 6);
  exact('continuity-retirement', 'tests/api/continuity-retirement.mjs', 32);
  exact('continuity-partitions', 'tests/api/continuity-partitions.mjs', 52);
  exact('intake-projections', 'tests/api/intake-projections.mjs', 14);
  exact('recovered-owner', 'tests/api/recovered-owner.mjs', 14);
  exact('recovered-owner-isolation', 'tests/api/recovered-owner-isolation.mjs', 13);
  exact('recovered-owner-backup', 'tests/api/recovered-owner-backup.mjs', 6);
  exact('release-intake-inventory', 'tests/security/release-intake-inventory.mjs', 2);
  exact('paired-build-compat', 'tests/security/paired-build-compat.mjs', 4);
  exact('adapter-contract', 'tests/security/release-adapter-contract.mjs', 2);
  exact('catalog-contract', 'tests/security/release-packaged-catalog.mjs', 10);
  exact('period-cutover', 'tests/c9-transport/period-cutover.mjs', 24);
  exact('protected-capture', 'tests/api/protected-capture.mjs', 81);
  exact('protected-keys', 'tests/api/protected-keys.mjs', 58);
  exact('protected-pages', 'tests/api/protected-pages.mjs', 19);
  exact('cutover-receiver', 'tests/api/cutover-receiver.mjs', 22);
  exact('cutover-activation', 'tests/api/cutover-activation.mjs', 16);
  exact('release-cutover-inventory', 'tests/security/release-cutover-inventory.mjs', 10);
  exact('review-inventory', 'tests/security/release-review-inventory.mjs', 8);
  exact('atomic-activation', 'tests/api/cutover-atomic.mjs', 6);
  exact('limited-json', 'tests/api/limited-json.mjs', 27);
  exact('review-cache', 'tests/api/review-cache-identity.mjs', 4);
  exact('testimonial', 'tests/api/testimonial-validation.mjs', 52);
  for (const [id, count, label] of [
    ['builder-proposal-only', 10, 'builder proposal tests'],
    ['builder-manual-review', 3, 'builder manual review tests'],
  ]) {
    python(id, ['tests/security/' + id + '.py'], output => {
      assert.equal(output.trimEnd(), 'PASS ' + count + ' ' + label);
      return count;
    });
  }
  exact('contract', 'tests/security/release-contract.mjs', 5);
  exact('revision', 'tests/security/release-identity.mjs', 6);
  exact('receipt-independent', 'tests/api/receipt-independent-boundary.mjs', 36);
  exact('marker-independent', 'tests/c9-transport/receipt-marker-isolation.mjs', 4);
  exact('projection', 'tests/api/receipt-projection.mjs', 38);
  exact('projection-v1', 'tests/api/receipt-projection-v1.mjs', 14);
  exact('browser-veto', 'tests/c9-transport/consistent-attribution.mjs', 16);
  exact('browser-selectors', 'tests/c9-transport/consistent-selectors.mjs', 16);
  exact('continuity-contract', 'tests/security/release-continuity.mjs', 5);
  exact('retry-contract', 'tests/security/release-retry.mjs', 1);
  exact('retry-late-claim', 'tests/api/safe-retry-claim.mjs', 8);
  exact('retry-audit', 'tests/api/safe-retry-audit.mjs', 6);
  exact('spelling', 'tests/c9-transport/consistent-spellings.mjs', 24);
  exact('ownership', 'tests/api/receipt-projection-ownership.mjs', 44);
  exact('prefix', 'tests/api/receipt-projection-prefix.mjs', 10);
  add('unit-d1', 'npm', ['test'], out => {
    for (const family of ['lead validation', 'outcome writeback', 'outcome measurement Slice 1']) {
      assert.match(out, new RegExp('[1-9][0-9]* ' + family + ' tests passed'), 'missing ' + family);
    }
    assert.match(out, /"remote_mutations": 0/);
    assert.match(out, /"execution": "local-only"/);
  });
  npm('coverage', 'verify:outcome-measurement-coverage', out => {
    const result = JSON.parse(out);
    assert(result.ok && result.routes.length && result.routes.every(row => !row.problems.length));
  });
  node('stage-a', ['scripts/verify-stage-a.mjs'], out => checkTap(out, 172));
  node('workerd', ['tests/api/stage-a-workerd.mjs', '--self-test'], expect(/PASS workerd .*0 outbound requests/));
  tests('handlers', [
    'tests/api/maintenance-canary.mjs', 'tests/api/maintenance-workerd.mjs', 'tests/c9-reviews/render.mjs',
    'tests/api/event-v2.mjs', 'tests/api/intake-v2.mjs', 'tests/api/challenge-v2.mjs',
  ]);
  // Verify the whole group and each file. Neither a missing suite nor
  // a new case in a different suite can satisfy a locked inventory.
  const handlers = [
    ['tests/api/receipt-intake-regression.mjs', 6],
    ['tests/api/receipt-conflicts.mjs', 60],
    ['tests/api/receipt-compound-echo.mjs', 20],
    ['tests/api/receipt-final-admission.mjs', 74],
    ['tests/api/structured-attribution.mjs', 39],
    ['tests/api/browser-ambiguity.mjs', 30],
    ['tests/api/preview-click-alias.mjs', 16],
    ['tests/api/preview-binding-regression.mjs', 4],
    ['tests/api/selector-roles.mjs', 49],
    ['tests/api/address-echo.mjs', 44],
    ['tests/api/stored-address.mjs', 47],
    ['tests/c9-transport/consent-period.mjs', 11],
    ['tests/c9-transport/consent-restoration.mjs', 5],
    ['tests/c9-transport/consent-duplicates.mjs', 12],
    ['tests/api/history-privacy.mjs', 31],
  ];
  const total = handlers.reduce((sum, [, count]) => sum + count, 0);
  node('integrated-handlers', ['--experimental-strip-types', '--test', '--test-reporter=tap',
    ...handlers.map(([file]) => file)], out => exactTap(out, total, 'integrated-handlers'));
  for (const [file, count] of handlers) {
    exact('handler-' + file.slice(file.lastIndexOf('/') + 1, -4), file, count);
  }
  for (const [id, file] of Object.entries({
    capacity: 'scripts/validate-booking-engine.mjs',
    recommendations: 'scripts/validate-wizard-recommendation.mjs',
    estimates: 'tests/api/planner-estimates.mjs',
    availability: 'tests/r13-r4/d1-availability-controlled-implementation.mjs',
    runtime: 'scripts/validate-r8-r1-runtime.mjs',
  })) node(id, ['--experimental-strip-types', '--permission', '--allow-fs-read=.', file]);
  python('transport-scope', ['tests/cpf/test_scope.py']);
  python('adapter-controls', ['tests/security/verify-release-adapters.py']);
  python('gallery-controls', ['tests/security/verify-release-gallery.py']);
  python('origins', ['tests/api/planner_origins.py']);
  node('forms', ['--experimental-strip-types', '--permission', '--allow-fs-read=.',
    '--test-reporter=tap', 'src/lib/forms/forms.test.mjs'], out => checkTap(out, 14));
  node('original-c9', ['scripts/verify-release-history.mjs', 'c9', 'tests/c9/release.test.mjs']);
  node('original-consent', ['scripts/verify-release-history.mjs', 'consent', 'tests/c9consent/offline.py']);
  node('original-retained', ['scripts/verify-release-history.mjs', 'retained',
    'tests/api/release-manifest.mjs', 'tests/api/asset-continuity.mjs', 'tests/api/contact-monitors.mjs',
    'tests/api/turnstile-boundary.mjs']);

  const build = (id, flags) => {
    variant = id;
    env = flags;
    npm(id, 'build');
    node(id + '-catalog', ['scripts/check-recovery-package.mjs', 'tests/api/current-catalog.mjs',
      'tests/security/verify-release-headers.mjs', 'tests/api/recovery-assets.mjs'],
      out => checkCatalog(out, id));
  };
  const postBuild = mode => {
    npm(mode + '-qa', 'qa:postbuild', expect(/Post-build QA verification passed/));
    node(mode + '-built', ['tests/api/v2-built.mjs', mode]);
    node(mode + '-text', ['tests/api/text-actions.mjs', mode]);
  };
  const widget = { HFLA_INTAKE_V2_ENABLED: 'true', PUBLIC_TURNSTILE_SITE_KEY: 'test-qualification' };
  const consent = { HFLA_CPF_PRODUCTION_GOOGLE: 'approved' };
  build('v1', {});
  npm('typecheck', 'typecheck');
  postBuild('v1');
  python('nine-forms', ['tests/browser/gate-a-nine-forms.py']);
  python('estimates-ui', ['tests/api/planner_estimates.py']);
  python('compiled-consent', ['tests/wave4-browser-compiled.py']);
  build('v2', { HFLA_INTAKE_V2_ENABLED: 'true', HFLA_LOCAL_DEMO: '1' });
  postBuild('v2');
  tests('continuity', ['tests/api/current-continuity.mjs'], [], ['v1']);
  for (const suite of ['v2-routes', 'v2-mobile-layout', 'v2-walkthrough']) {
    python(suite, ['scripts/verify-release-demo.py', suite]);
  }
  build('keyed', widget);
  node('widget', ['scripts/verify-release-widget.mjs'], out => exactTap(out, 20, 'widget'), ['v1']);
  // The mobile suite pins its own inert widget and cannot consume any
  // production-mode markup. Its standalone output is never used as dist.
  variant = undefined;
  env = { HFLA_INTAKE_V2_ENABLED: 'true', PUBLIC_TURNSTILE_SITE_KEY: 'local-test-only' };
  node('mobile-build', ['node_modules/astro/bin/astro.mjs', 'build', '--silent', '--outDir', '<mobile-v2>']);
  add('mobile', 'python', ['-B', 'tests/api/mobile-cta-reach.py', '<mobile-v2>', '<mobile-check>'],
    expect(/56 cases, 0 failed/), ['mobile-build']);
  add('mobile-entry', 'python', ['-B', 'tests/api/mobile-entry-actions.py', '<mobile-v2>', '<mobile-entry>'],
    expect(/40 cases, 0 failed/), ['mobile-build']);
  node('mobile-pixels', ['tests/api/mobile-header-pixels.mjs', '<mobile-v2>', '<mobile-pixels>'], out => {
    for (const engine of ['chromium','webkit']) for (const path of ['home','contact','hire'])
      for (const dpr of [1,2]) for (const size of [100,200]) {
        const prefix = engine + '-' + path + '-' + dpr + 'x-' + size + ' dark pixels ';
        assert.equal(out.split(/\r?\n/).filter(line => line.startsWith(prefix) && line.endsWith(' []')).length, 1,
          'missing or failed native frame for ' + prefix);
      }
    return 24;
  }, ['mobile-build']);
  const channels = mode => python(mode + '-channels', ['tests/api/campaign-contract.py', mode], out => {
    assert.deepEqual(out.trim().split(/\r?\n/), ['PASS chromium 21/21','PASS webkit 21/21']);
    return 42;
  });
  build('legacy-consent', consent);
  channels('legacy-consent');
  python('legacy-browser', ['tests/api/stage_a_preview.py', '--local'], checkBrowsers);
  python('legacy-withdrawal', ['tests/api/consent-legacy.py']);
  python('legacy-replies', ['tests/api/consent-replies.py', 'v1']);
  python('legacy-in-flight', ['tests/api/consent-in-flight.py', 'v1']);
  python('legacy-planner', ['tests/security/verify-release-planner.py'], expect(/planner cases with verified diagnostic frames/));
  python('offline-consent', ['tests/security/verify-release-consent.py'], expect(/PASS 12 current campaign and consent cases/));
  build('previous', { ...widget, ...consent, HFLA_QUOTE_UI: 'previous' });
  tests('previous-monitors', ['tests/api/contact-monitors.mjs']);
  build('current', { ...widget, ...consent });
  tests('current-monitors', ['tests/api/contact-monitors.mjs']);
  python('current-browser', ['tests/security/verify-release-paid.py','tests/api/v2-conversion.py'], checkBrowsers);
  channels('current');
  for (const engine of ['chromium','webkit']) {
    python('submit-' + engine, ['-I', 'tests/api/submit-guard.py', '--engine', engine],
      out => checkSubmission(out, engine));
    python('version-switch-' + engine, ['tests/api/safe-retry-local.py', '--engine', engine], out => {
      assert.equal(out.trim().split(/\r?\n/).at(-1), 'PASS ' + engine + ' 18 mixed-version cases, 0 outbound requests');
      return 18;
    });
  }
  python('address', ['tests/api/address_isolation.py']);
  python('prechoice', ['tests/api/prechoice_reload.py']);
  python('history-privacy', ['tests/api/history_reload.py']);
  python('history-fragments', ['tests/api/history_fragments.py']);
  python('current-replies', ['tests/api/consent-replies.py', 'v2']);
  python('current-in-flight', ['tests/api/consent-in-flight.py', 'v2']);
  python('consent-period', ['tests/api/consent-period.py']);
  python('recovery', ['tests/api/intake-recovery.py'], checkRecovery);
  python('recovery-webkit', process.platform === 'win32'
    ? ['tests/api/recovery-webkit.py'] : ['tests/api/intake-recovery.py', '--engine', 'webkit'], checkRecovery);
  build('preview', { ...widget, ...consent, NODE_ENV: 'production', CF_PAGES: '1',
    CF_PAGES_BRANCH: 'event-platform/stage-a-client' });
  python('preview-address', ['tests/api/address_isolation.py', '--preview']);
  build('review', { CF_PAGES: '1', CF_PAGES_BRANCH: 'event-platform/release-candidate-1230',
    PUBLIC_TURNSTILE_SITE_KEY: 'test-qualification' });
  tests('review-contact', ['tests/security/verify-release-review.mjs']);
  build('pages', { CF_PAGES: '1', CF_PAGES_BRANCH: 'event-platform/p66-stage-1' });
  node('worker', ['node_modules/wrangler/bin/wrangler.js', 'pages', 'functions', 'build', '--outfile', 'worker.js']);
  variant = undefined;
  env = {};
  add('dependencies', 'osv-scanner', ['scan', 'source', '--no-resolve', '--lockfile=package-lock.json', '--format=json', '--all-packages']);
  return steps;
}
