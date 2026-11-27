# Invention Engine

An autonomous research lab that runs on a schedule in the cloud. It keeps an evidence ledger,
generates competing hypotheses, attacks them in a debate, evolves the survivors, designs
experiments with a fixed success threshold, runs approved prototypes in a sandbox, and learns from
every result. Missions are data files; the first one is Telegram community acquisition, but nothing in
the engine is specific to Telegram.

**Status:** 19 passing tests (offline, scripted agents, plus a Worker HTTP test). Deploys to Cloudflare from GitHub Actions (`.github/workflows/deploy.yml`). No real-model research has run yet; the first deploy's smoke test is the first. See `docs/INTELLIGENCE.md` for every capability and its status, and `docs/BENCHMARK.md` for the measurement.

## What makes it more than a prompt chain

| Mechanism | Where | What it guarantees |
|---|---|---|
| Evidence ledger with epistemic status | `claims` table, `engine.research()` | A claim becomes `verified` only if its quote is found in text the engine fetched itself. Seeds always start as `assumption`. |
| Deterministic feasibility proofs | `src/engine/feasibility.ts` | Hypotheses declare the capabilities they need. A verified forbidding claim or a policy rule blocks them, with the proof chain and source link stored. If everything is blocked, an infeasibility report is written. |
| Rejection memory | `src/engine/search.ts` `duplicateOfRejected` | A rejected or blocked idea cannot come back unless evidence about its capabilities changed since. |
| Competing agents | `ideate()`, `debate()` | Inventor and Cross-Domain generate independently; Devil's Advocate attacks; Inventor rebuts; Chief Scientist judges. Roles can run on different models (`ROLE_ROUTES`) so critics don't share the inventor's blind spots. |
| Search | UCT (Monte Carlo tree search) + MAP-Elites | UCT picks which lineage to refine; MAP-Elites keeps the best idea per niche so diversity survives. Evolution does mutation (fix critiques) and crossover (combine niches). |
| Real experiments | `src/runner/prototype.ts`, `.github/workflows/prototypes.yml` | Approved prototype code runs in a separate process with an empty environment, a memory cap and a timeout, on a disposable GitHub Actions machine. Results flow back as verified experiment evidence and are backpropagated up the lineage. |
| Self-improvement | `reviewMethods()` | Every N cycles the Supervisor proposes one change to an agent's instructions. You approve it, it runs on trial, and it is adopted or reverted based on discoveries per model call. |
| Outcome metrics | `store.metrics()` | Verified discoveries, experiments passed/failed, prototypes, validated hypotheses, infeasibility proofs, cost. Not idea counts. |
| Resource control | `src/engine/supervisor.ts` | Every model call goes through the budget gate. Paid models are refused while the budget is 0. Live experiments, prototypes and method changes need your approval. |
| Project intelligence | `inspectProjects()` | Reads your existing repos (read-only, GitHub API) once and records what they can and cannot do as evidence. |
| Notifications | `src/tools/notify.ts` | Messages only you (your own Telegram bot chat) when there is a verified result. |

## Layout

```
schema.sql                    D1/SQLite schema (missions, claims, sources, hypotheses, critiques,
                              experiments, approvals, decisions, costs, artifacts, history, method_changes, events)
missions/telegram-acquisition.json   First mission: policy, seed claims to verify, open gaps
missions/_template.json       Start any other mission from this
src/engine/engine.ts          The research loop (event-driven state machine)
src/engine/{feasibility,search,supervisor,seed}.ts
src/agents/roles.ts           12 roles, honesty rules, JSON contract
src/models/provider.ts        Workers AI, Anthropic, any OpenAI-compatible endpoint, scripted (tests)
src/tools/research.ts         Docs fetch (allowlisted), arXiv, GitHub search, repo inspection
src/worker/                   Cloudflare Worker: cron scheduler, JSON API, private dashboard
src/runner/prototype.ts       Sandboxed prototype execution
scripts/run-cycle.ts          Run a cycle locally against real sources with any model
scripts/run-prototypes.ts     Runner used by the GitHub Action
scripts/demo-offline.ts       Full cycle with the scripted lab (hand-written replies, no AI), no network or cost
scripts/benchmark.ts          Engine vs one-prompt baseline, recorded and replayable
src/bench/                    Benchmark and record/replay layer
```

## Try it

```
npm install
npm test                                   # 14 tests, offline
npm run build && node dist/scripts/demo-offline.js demo-state.json
```

Real cycle on your machine (needs a model; a free OpenAI-compatible endpoint works):

```
OPENAI_BASE_URL=https://... OPENAI_API_KEY=... OPENAI_MODEL=... OPENAI_PRICE=0,0 npm run cycle
```

If the price is unknown, leave `*_PRICE` unset: the engine then treats the model as paid and refuses it at budget 0.

## Deploy (free tier, from GitHub Actions)

Add two repository secrets, `CLOUDFLARE_API_TOKEN` and `ADMIN_TOKEN`, and push to `main`. `scripts/cf-deploy.sh` creates the D1 database, applies the schema, deploys the Worker with its 15-minute schedule, sets the password, creates the first mission and runs a smoke test with real Workers AI calls. Other workflows: `prototypes.yml` (runs approved prototypes), `benchmark.yml` (three-arm benchmark), `internal-research.yml` (weekly self-improvement).

### Manual deploy

1. `npx wrangler login`, then `npx wrangler d1 create invention-engine` and paste the id into `wrangler.toml`.
2. `npx wrangler d1 execute invention-engine --remote --file schema.sql`
3. `npx wrangler secret put ADMIN_TOKEN` (long random string). Optional: `OWNER_TELEGRAM_BOT_TOKEN`, `OWNER_CHAT_ID`, `GITHUB_TOKEN`.
4. `npx wrangler deploy`
5. Create the mission: `curl -X POST https://<worker>/api/missions -H "authorization: Bearer $TOKEN" -H content-type:application/json --data @missions/telegram-acquisition.json`
6. For prototypes, add repo secrets `ENGINE_URL` and `ENGINE_TOKEN`; the workflow runs every 6 hours.

Recommended: put the Worker behind Cloudflare Access (free for small teams) in addition to the token.

See `docs/ARCHITECTURE.md` for the design and limits and `docs/OSS-EVALUATION.md` for the open-source review.

## API (used by the dashboard; the redesigned UI can build on it)

`GET /api/state?mission=` · `GET /api/tree?mission=` (invention tree as nodes/edges) · `GET /api/export` (every table as JSON)
· `POST /api/missions` · `POST /api/missions/:id/{cycle,pause,resume}` · `POST /api/approvals/:id {approved}`
· `POST /api/experiments/:id/result` · `GET /api/experiments/ready` · `POST /api/tick` · `POST /api/stop {on}` (emergency stop)
