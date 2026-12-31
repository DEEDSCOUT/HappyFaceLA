import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { checkIdentity, childEnvironment } from '../../scripts/verify-release-checks.mjs';

const root = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'release-identity-'));
after(() => {
  process.chdir(root);
  rmSync(scratch, { recursive: true, force: true });
});
const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=false',
  '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', ...args],
{ encoding: 'utf8', env: childEnvironment(process.env), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
process.chdir(scratch);
git('init', '-q', '--initial-branch=main', 'repo');
process.chdir('repo');
const commit = (name, tree, ...parents) =>
  git('commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', name);
const empty = git('write-tree');
const base = commit('base', empty);
writeFileSync('tracked', 'fixture\n');
git('add', 'tracked');
const tree = git('write-tree');
const head = commit('head', tree, base);
const merge = commit('merge', tree, base, head);
const next = commit('same tree, new head', tree, head);
const again = commit('new merge', tree, base, next);
const remote = (branch, sha) => git('update-ref', 'refs/remotes/origin/' + branch, sha);
remote('main', base);
remote('feature/topic', head);
const checkout = sha => {
  git('checkout', '--quiet', '--detach', sha);
  return { head: git('rev-parse', 'HEAD'), tree: git('rev-parse', 'HEAD^{tree}'),
    status: git('status', '--porcelain') };
};
const repository = { full_name: 'fixture/site' };
const env = { ...childEnvironment(process.env), GITHUB_ACTIONS: 'true',
  GITHUB_EVENT_PATH: join(scratch, 'event.json'), GITHUB_REPOSITORY: repository.full_name };
const pr = { ...env, GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: merge,
  GITHUB_REF: 'refs/pull/7/merge', GITHUB_BASE_REF: 'main', GITHUB_HEAD_REF: 'feature/topic',
  PR_HEAD_SHA: head, PR_BASE_SHA: base };
const request = { number: 7, state: 'open', merge_commit_sha: null,
  head: { sha: head, ref: 'feature/topic', repo: repository },
  base: { sha: base, ref: 'main', repo: repository } };
const payload = { repository, number: 7, action: 'opened', pull_request: request };
function verify(source, context, event) {
  writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(event));
  checkIdentity(source, source, context);
}

test('a detached local commit still honors every supplied revision', () => {
  const source = checkout(head);
  checkIdentity(source, source, {});
  checkIdentity(source, source, { GITHUB_SHA: head });
  for (const key of ['GITHUB_SHA', 'CF_PAGES_COMMIT_SHA', 'COMMIT_SHA']) {
    assert.throws(() => checkIdentity(source, source, { [key]: merge }));
  }
});

test('the release runs on the exact PR head, never the merge commit with its identical tree', () => {
  const merged = checkout(merge);
  assert.throws(() => verify(merged, pr, payload));
  const source = checkout(head);
  assert.equal(source.tree, merged.tree);
  verify(source, pr, payload);
  for (const sha of [base, head, commit('reversed', tree, head, base),
    commit('wrong tree', empty, base, head), commit('other parent', tree, base, next)]) {
    assert.throws(() => verify(source, { ...pr, GITHUB_SHA: sha }, payload));
  }
  for (const key of ['CF_PAGES_COMMIT_SHA', 'COMMIT_SHA']) {
    assert.throws(() => verify(source, { ...pr, [key]: merge }, payload));
  }
});

test('PR identity must agree with the event file, runner context and fetched base', () => {
  const source = checkout(head);
  verify(source, pr, payload);
  for (const key of ['GITHUB_ACTIONS', 'GITHUB_EVENT_PATH', 'GITHUB_EVENT_NAME', 'GITHUB_REPOSITORY',
    'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_BASE_REF', 'GITHUB_HEAD_REF', 'PR_HEAD_SHA', 'PR_BASE_SHA']) {
    const context = { ...pr };
    delete context[key];
    assert.throws(() => verify(source, context, payload), key);
  }
  for (const patch of [{ GITHUB_EVENT_NAME: 'workflow_dispatch' }, { GITHUB_REF: 'refs/pull/8/merge' },
    { GITHUB_SHA: merge.slice(0, 8) }, { PR_HEAD_SHA: next }, { PR_BASE_SHA: head }]) {
    assert.throws(() => verify(source, { ...pr, ...patch }, payload));
  }
  for (const event of [{}, { ...payload, number: 8 }, { ...payload, repository: {} },
    { ...payload, action: 'closed' }, ...[{ number: 8 }, { state: 'closed' }, { head: {} }, { base: {} },
      { head: { ...request.head, sha: next } }, { base: { ...request.base, sha: head } },
      { head: { ...request.head, ref: 'other' } }, { base: { ...request.base, ref: 'other' } },
    ].map(change => ({ ...payload, pull_request: { ...request, ...change } }))]) {
    assert.throws(() => verify(source, pr, event));
  }
  writeFileSync(env.GITHUB_EVENT_PATH, '{');
  assert.throws(() => checkIdentity(source, source, pr));
  remote('main', next);
  try { assert.throws(() => verify(source, pr, payload)); }
  finally { remote('main', base); }
});

test('a newer PR revision cannot inherit a passing check even when the tree is unchanged', () => {
  const source = checkout(head);
  remote('feature/topic', next);
  try {
    assert.throws(() => verify(source, pr, payload));
    const updated = checkout(next);
    const event = { ...payload, action: 'synchronize', after: next,
      pull_request: { ...request, head: { ...request.head, sha: next } } };
    const context = { ...pr, PR_HEAD_SHA: next, GITHUB_SHA: again };
    assert.throws(() => checkIdentity(source, updated, {}));
    assert.throws(() => verify(updated, pr, payload));
    assert.throws(() => verify(updated, { ...context, GITHUB_SHA: merge }, event));
    verify(updated, context, event);
  } finally { remote('feature/topic', head); }
});

test('only the pushed main SHA may pass a push, even if the runner SHA matches HEAD', () => {
  const source = checkout(base);
  const context = { ...env, GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: base };
  const event = { repository, ref: context.GITHUB_REF, after: base, deleted: false, head_commit: { id: base } };
  verify(source, context, event);
  for (const change of [{ after: head }, { after: '' }, { deleted: true }, { repository: {} },
    { head_commit: { id: head } }, { ref: 'refs/heads/other' }, { pull_request: request }]) {
    assert.throws(() => verify(source, context, { ...event, ...change }));
  }
  for (const change of [{ GITHUB_REF: 'refs/heads/other' }, { GITHUB_SHA: head },
    { GITHUB_EVENT_NAME: 'pull_request' }, { PR_HEAD_SHA: head }, { GITHUB_ACTIONS: 'false' }]) {
    assert.throws(() => verify(source, { ...context, ...change }, event));
  }
  assert.throws(() => verify(source, { GITHUB_ACTIONS: 'true', GITHUB_SHA: base }, event));
  remote('main', head);
  try { assert.throws(() => verify(source, context, event)); }
  finally { remote('main', base); }
});

test('the required read-only job pins the PR from the event before running any project code', () => {
  const workflow = readFileSync(join(root, '.github/workflows/verify-release.yml'), 'utf8');
  assert.match(workflow, /permissions:\s+contents: read\s+jobs:\s+verify-release:/);
  assert.doesNotMatch(workflow, /: write|\$\{\{[^\n}]*\bsecrets(?:\.|\[)|pull_request_target|unset GITHUB_SHA/);
  for (const line of ['PR_HEAD_SHA: ' + '$' + '{{ github.event.pull_request.head.sha }}',
    'PR_BASE_SHA: ' + '$' + '{{ github.event.pull_request.base.sha }}']) assert(workflow.includes(line));
  let last = -1;
  for (const line of ['test "$(git rev-parse HEAD)" = "$GITHUB_SHA"', 'git checkout --detach "$PR_HEAD_SHA"',
    'test "$(git rev-parse HEAD)" = "$PR_HEAD_SHA"', 'node scripts/guard-stripe-secrets.mjs',
    'npm ci', 'run: npm run verify:release']) {
    const index = workflow.indexOf(line);
    assert(index > last, line);
    last = index;
  }
});
