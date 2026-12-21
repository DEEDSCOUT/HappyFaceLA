# Phase 2B release controls

Only 2B-1, 2B-3 and the approved planner copy are candidates. Service-area source and indexing stay at the main baseline. CI and Preview have no permission to run recovery. No workflow here merges or promotes a build.

## Offline qualification

Build the report-only default with `npm run verify:release`. Run `node --test tests/browser/edge-headers.mjs tests/api/turnstile.mjs`. Set `HFLA_OFFLINE_CSP_DRILL=1` and run `python -B -m unittest discover -s tests/browser -p "test_*.py"` with Edge and Python Playwright. This uses an offline browser and simulated Pages responses. It cannot certify zone injection.

## After separate written production approval

1. Pin the approved draft head, green CI and Preview, production main and the active successful Pages deployment for `47f7e4b23bcb1bda9a815dbe72fbfbab220ec9f2`. Freeze parallel promotions. Verify Pages rollback access, the stored prior binding inventory and safe restoration of the prior build settings. Preserve current secret custody. Stop before merge on drift or missing recovery access.
2. Validate the intended production Turnstile host configuration and production-only bindings. Start with `HFLA_CSP_STAGE=report-only` or leave it absent. Only after approval merge the exact reviewed tree. Confirm the resulting Git SHA, successful production deployment ID and served revision. Rebuild matching headers in a clean, trusted checkout of that SHA with `CF_PAGES_COMMIT_SHA` pinned. Keep the browser and recovery runner ready before exposure.
3. Run the watcher from that verified release tree only. Inject `CLOUDFLARE_ACCOUNT_ID`, narrowly scoped `CLOUDFLARE_API_TOKEN`, `HFLA_CANDIDATE_DEPLOYMENT_ID`, `HFLA_CANDIDATE_SHA`, `HFLA_ROLLBACK_DEPLOYMENT_ID`, `HFLA_ROLLBACK_SHA` and the explicit arm value `HFLA_PAGES_ROLLBACK_ARM=happyfacesla:production:instant-rollback` through the trusted process environment. Never use PR CI credentials. Run `python -B scripts/phase2b_watch.py --watch-production report-only`.
4. The watch samples 33 routes on desktop and mobile, performs a final sweep starting after five minutes and checks the matching revision, headers, form safety, Checkout 503, errors, policy events, both gateway executions and Insights loading and emission. It discards outgoing measurements. No remote CSP collector is required. Require exit 0 and a positive pass result.
5. Only if the written approval includes enforcement and observation passed, rebuild the same revision with `HFLA_CSP_STAGE=enforce`. Recheck the new deployment ID, local build and public revision, refresh the candidate pin and run `python -B scripts/phase2b_watch.py --watch-production enforce` for the same interval. There is no automatic promotion.

## Failure and containment

An armed sweep failure attempts one Pages Instant Rollback after checking the active candidate and known prior deployment again. Exit 1 means that recovery was verified via Pages identity, binding inventory and public checks. Exit 2 or any missing result is a stop with no assurance of recovery. If the process fails before arming or stops unexpectedly, independently inspect Pages state and recover only the approved candidate to the pinned prior deployment under the same guard. Never repeat an ambiguous POST or overwrite an unrelated deployment. Restore future project build settings separately and freeze further merges until reviewed. Pages rollback does not revert Git, change project settings or rewind databases. End the watch by clearing ephemeral process variables.
