import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const contextKeys = ['GITHUB_ACTIONS', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH', 'GITHUB_REF',
  'GITHUB_BASE_REF', 'GITHUB_HEAD_REF', 'PR_HEAD_SHA', 'PR_BASE_SHA', 'PR_HEAD_REPOSITORY'];

// A local SHA is always a direct pin. Only a verified PR event can identify
// a different commit, and only when Git proves its parents and exact tree.
export function checkEventIdentity({ head, tree }, env, gitEnv) {
  if (!contextKeys.some(key => Object.hasOwn(env, key))) {
    if (Object.hasOwn(env, 'GITHUB_SHA')) assert.equal(env.GITHUB_SHA, head, 'GITHUB_SHA does not match HEAD');
    return;
  }
  assert(env.GITHUB_ACTIONS === 'true' && ['pull_request', 'push'].includes(env.GITHUB_EVENT_NAME),
    'incomplete or unsupported Actions event');
  assert.match(env.GITHUB_SHA, /^[a-f0-9]{40}$/, 'invalid event revision');
  assert.match(env.GITHUB_REPOSITORY, /^[\w.-]+\/[\w.-]+$/, 'invalid repository');
  let event;
  try {
    event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  } catch {
    throw Error('missing or unreadable Actions event');
  }
  assert(event?.repository?.full_name === env.GITHUB_REPOSITORY, 'event repository mismatch');
  const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args],
    { env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = branch => git('show-ref', '--verify', '--hash', 'refs/remotes/origin/' + branch);
  const main = remote('main');

  if (env.GITHUB_EVENT_NAME === 'push') {
    assert(!Object.hasOwn(event, 'pull_request') && !env.PR_HEAD_SHA && !env.PR_BASE_SHA &&
      !env.PR_HEAD_REPOSITORY && !env.GITHUB_BASE_REF && !env.GITHUB_HEAD_REF, 'mixed push and PR context');
    assert(env.GITHUB_REF === 'refs/heads/main' && event.ref === env.GITHUB_REF && event.deleted === false,
      'expected a push to main');
    assert(env.GITHUB_SHA === head && event.after === head && event.head_commit?.id === head &&
      main === head, 'push revision mismatch');
    return;
  }

  const pr = event.pull_request;
  assert(['opened', 'reopened', 'synchronize'].includes(event.action) && pr?.state === 'open' &&
    Number.isSafeInteger(event.number) && event.number > 0 && pr.number === event.number &&
    env.GITHUB_REF === 'refs/pull/' + event.number + '/merge', 'invalid PR event');
  assert(pr.base?.ref === 'main' && env.GITHUB_BASE_REF === 'main' &&
    pr.base.repo?.full_name === env.GITHUB_REPOSITORY && pr.base.sha === main &&
    env.PR_BASE_SHA === main, 'PR base differs from fetched main');
  assert(env.GITHUB_HEAD_REF && pr.head?.ref === env.GITHUB_HEAD_REF && pr.head.sha === head &&
    env.PR_HEAD_SHA === head && (event.action !== 'synchronize' || event.after === head),
    'PR head differs from checkout');
  const source = env.PR_HEAD_REPOSITORY ?? env.GITHUB_REPOSITORY;
  assert(source && pr.head.repo?.full_name === source, 'PR source repository mismatch');
  if (source === env.GITHUB_REPOSITORY) {
    assert(remote(pr.head.ref) === head, 'PR branch advanced since the event');
  }

  // The webhook may arrive while GitHub is still computing mergeability.
  // Verify the runner's actual merge object independently of that snapshot.
  if (pr.mergeable === true) assert(pr.merge_commit_sha === env.GITHUB_SHA, 'PR merge SHA mismatch');
  assert(git('show', '-s', '--format=%H %P %T', env.GITHUB_SHA) ===
    [env.GITHUB_SHA, main, head, tree].join(' '), 'invalid PR merge parents or tree');
}
