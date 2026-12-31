\# Repository Agent Protocol



\## Global release lock



This repository is under draft-only development unless the owner explicitly authorizes release.



Forbidden without explicit owner authorization:

\- Production deployment

\- Live Stripe charges

\- DNS changes

\- Ads changes

\- SEO/indexing/GSC/sitemap/robots/canonical changes

\- Secret exposure

\- Publishing happyfacesla.com changes

\- Mutating external production systems



\## Developer Agent: Codex



Codex may:

\- Read the GitHub issue

\- Implement local code changes

\- Run local tests/builds

\- Create a feature branch

\- Open a draft PR

\- Comment progress on the GitHub issue



Codex must not:

\- Deploy

\- Enable live payments

\- Use production Stripe keys

\- Change secrets

\- Merge its own PR

\- Mark work approved

## Review and approval

Scoped Stage A development may continue under the current owner instructions
without a GitHub review comment. A review cannot authorize a merge, release
or external change. Keep all required branch protections and release checks.

---

## Mandatory session-start protocol (anti-regression — issue #38)

Before editing, identify the mode and verify the starting revision.

For a Mode 1 continuation explicitly pinned by the owner, verify the requested
branch, exact SHA and clean worktree locally. Run `npm run guard:owner-baseline`
and stop on any mismatch or guard failure. Record the preflight privately.
Keep the pinned branch in place and respect any limits on external access.

For new branches and Release Mode, run the full source preflight below.

```bash
git fetch origin --prune
git switch main
git pull --ff-only origin main
git status --short
git log --oneline -n 12
npm run guard:owner-baseline
```

> Working in a detached worktree where `main` is checked out elsewhere? Create
> your work branch directly from the latest remote tip instead:
> `git fetch origin --prune && git switch -c <branch> origin/main`, then run
> `npm run guard:owner-baseline`.

Record the preflight before editing. Post it on a PR or issue only when authorized.

```text
Base branch: main
Base SHA:
Production source expected: main
Owner baseline guard: PASS
Uncommitted changes: none
Files planned for edit:
Explicit owner authorization source:
```

### Hard stop — do NOT edit if any of these are true

- the pinned Mode 1 branch or SHA differs from the owner selection
- the full source preflight applies and the branch is neither current `main` nor freshly cut from `origin/main`
- the full source preflight applies and local `main` differs from `origin/main`
- `npm run guard:owner-baseline` fails
- uncommitted changes exist
- the planned edit touches images without explicit owner approval
- the planned edit touches the PR #12 SEO baseline without regression proof
- the planned edit changes phone / business facts without owner confirmation
- the homepage / soccer / Plan My Party baselines would change unintentionally
- Cloudflare Pages production source is not `main`

The single source of truth is `docs/OWNER_SOURCE_OF_TRUTH.md`. The guard
(`scripts/guard-owner-baseline.mjs`) mechanically enforces it. Never bypass,
weaken, or comment out the guard to make a PR pass — fix the regression instead.

### Deployment

Production deploys **only** via Cloudflare Pages git auto-deploy from `main`.
`wrangler pages deploy dist` and any manual `dist` upload are forbidden unless
the owner separately authorizes it.

## Stage A autonomous website work

Read the [release playbook](docs/CODEX_AUTONOMOUS_PLAYBOOK.md) before
selecting work or editing. Follow the owner selection and technical Brain.
Preserve the release lock, baseline guard and Pages Git auto-deploy rules.
Use targeted local checks in Mode 1 and close each run in the private Fast
Machine Brain. Use the Executive Control Board only at authorized milestones.

In Release Mode, use disjoint worktrees, locked failing tests, blind reviews
and one combined candidate per deployment. Apply the selected lane's checks
to its exact commit. All seven gates must pass together for Lane 1.
Only a written Tier 2 grant covering that release, its merge and its recovery
can authorize an exception to the draft-only and self-merge restrictions.
The playbook grants no authority. A failed gate blocks shipping. After
deployment, roll back immediately under the verified recovery grant if any
check fails, including during the continuous ten-minute watch.
