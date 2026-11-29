# Compute providers and the compute router

The engine's compute lab can run on more than one free provider, so research does not stop when one of them is out
of free quota (GitHub Actions stopped starting jobs on 2026-11-29 when the account's free minutes ran out).
The code is `src/compute/router.ts`; the heartbeat's research driver calls it.

## Rules
- Only free plans that cannot bill are integrated. Each provider is also capped by the router at 80% of its free
  allowance, paced over the month (by day d of an n-day month at most 80% x d/n is used).
- One batched run at a time: a run works through the whole compute queue; caches keep prepared data and weights.
- Private workloads (this repo's code, the engine's experiments) go only to providers where the project is private.
- Outside runners get a short-lived ticket (random, stored only as a hash, 3 hours, revoked when the run settles)
  with the `compute` scope: only the lab's own routes. No ADMIN_TOKEN or Cloudflare API token is stored there.
- The sandbox is the same everywhere (`scripts/compute/lab-run.sh`): no network, no secrets, no labels.

## Providers
| Provider | Status | Free allowance | Why |
|---|---|---|---|
| GitHub Actions | integrated | 2,000 min/month (account-wide) | own budget gate |
| CircleCI Free | integrated, needs owner sign-up | 30,000 credits = 3,000 min/month on Linux VM medium | no card, private repos, jobs stop (never bill) when credits run out; AUP and terms have no rule against this workload |
| Azure Pipelines | not yet | 1,800 min/month for private projects, after a free-grant request form | needs the owner's request; later |
| Kaggle notebooks | not yet | free CPU sessions | container without network namespaces, so the sandbox cannot be proven; only for public, generic work |
| Google Cloud Build | rejected | free minutes only with a billing account and card | usage past the free tier is billed, so 0 SAR cannot be guaranteed |

## CircleCI setup (owner)
1. Sign up at https://circleci.com/signup/ with GitHub, Free plan, no card. Set up the project `invention-os` using the existing `.circleci/config.yml`.
2. Personal API token at https://app.circleci.com/settings/user/tokens, saved as the Worker secret `CIRCLECI_TOKEN`.
3. A Cloudflare Access service token (Zero Trust > Access > Service auth), saved as the CircleCI project variables `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
