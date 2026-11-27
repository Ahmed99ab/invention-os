# Invention OS

A private, autonomous scientific research and invention lab that runs in the cloud on a schedule, for any number of
projects. It keeps an evidence ledger in which nothing becomes "verified" without a verbatim quote from a source it
fetched itself. It generates competing hypotheses and attacks them in debate, checks patents for prior art, evolves
the ideas that survive, designs experiments with fixed success thresholds and runs approved prototypes in a sandbox.
It also improves itself within limits the owner sets. Arabic is the default language, with English one tap away.

It is deliberately not a general-purpose assistant. The evolution policy refuses changes that drift that way.

## Status (27 Nov 2026)

| Area | Status | Tested how |
|---|---|---|
| Research loop: evidence ledger, deep multi-hop research, contradictions, value-of-information ordering, debate, UCT + MAP-Elites, evolution, adaptive stopping | Built | 38 automated tests; offline scripted agents plus the Worker over HTTP |
| Blind-spot detector, novelty detector, uncertainty detector | Built | Tests |
| Patent prior-art checks (USPTO PatentsView) | Built. Needs a free key; without it the engine records "patent check unavailable" | Tests with a fake patent source. The live API format is not verified yet: this sandbox cannot reach it |
| Arabic: default language, Arabic outputs and notifications, English queries for papers and patents, Arabic-aware search and novelty | Built | Tests |
| Multiple projects: create, import (text, GitHub repos, links), archive and resume, per-project budgets, isolation, cross-project evidence with sharing levels | Built | Tests |
| Evolution engine: radar (models, repos, papers), graded model evaluation, roadmap, releases, automatic rollback, audit log, tiered autonomy | Built | Tests. Live runs need the deployment |
| Owner-only security: password sign-in (hashed, rate-limited, recoverable), optional passkeys, revocable sessions and devices, login history, suspicious-login alerts, lockout, recovery codes, Cloudflare Access verification, scoped machine tokens, encrypted backups, Dependabot patches | Built | Attack tests on every page and API. Passkeys also checked in Cloudflare's real runtime (workerd) |
| Installable app (phone and computer) | Built | Manifest, icons and service worker served and tested |
| Deployment to Cloudflare, scheduled runs, live end-to-end mission | **Pending**: needs the private GitHub repository and two secrets (see below) | Smoke and security checks run automatically on every deploy |
| Hypothesis and simulation lab: synthetic populations (choice models), platform models for 9 platforms (documented vs estimated vs unknown), discrete-event API workloads, network spread, combined experiments, replications, pre-registered verdicts, sensitivity, optimisation, calibration, compliance checks | Built. Runs on GitHub Actions with the prototypes job; the engine's experimenter queues virtual experiments, and results stay `hypothesis`, never verified | 8 tests, plus 5 acceptance experiments with real numbers in [docs/LAB-RESULTS.md](docs/LAB-RESULTS.md) |
| Lab predictions compared with real observations | **Pending**: no consented real observations recorded yet; endpoint and calibration are built and tested | Test on a model with a known answer |
| PDF import, semantic (embedding) search, general web search | Not built yet | |

## How it is protected

The full setup and recovery guide is in [docs/SECURITY.md](docs/SECURITY.md).

1. **Cloudflare Access** (Zero Trust, free) lets only the owner's email reach the app. The Worker verifies the
   Access token on every request, so the Access check cannot be bypassed.
2. **A strong password** signs the owner in from any device. Passkeys (Face ID, Touch ID, Windows Hello) are optional.
   - Sessions are kept on the server, so they can be listed and revoked from any device.
   - The static `ADMIN_TOKEN` cannot sign anyone in. It only creates the first password, and narrow machine tokens are derived from it.
3. **Scheduled runners** use scoped tokens plus an Access service token created for each run and deleted afterwards.
   They cannot touch security, autonomy levels, budgets, approvals or repository settings.
4. **Confidential missions** (the default) are never sent to model providers outside the owner's Cloudflare account.
   - When the owner turns this off, prompts are stripped of emails, numbers and credentials first.
   - Research searches send only short keyword queries.

## Layout

```
schema.sql                 D1 schema: projects, documents, missions, evidence, hypotheses, experiments, approvals,
                           evolution items, releases, audit, passkeys, sessions, login events, ...
missions/*.json            Mission files (najda-lost-cat-matching.json is the first real mission)
imports/*.md               Material to import into projects (read-only summaries of the owner's repos)
src/engine/                Research loop, feasibility proofs, search, supervisor (budgets, routing)
src/lab/                   Hypothesis and simulation lab: population, platforms, models, experiment runner, queue
src/evolution/             Evolution policy (protected), model evaluation suite, runtime (releases, rollback)
src/security/              Passkeys, sessions, Cloudflare Access verification, redaction, login page
src/worker/                Cloudflare Worker: API, dashboard, cron
scripts/                   Deploy, Access setup, machine auth, evolution runner, mission starter, benchmark
.github/workflows/         deploy, evolution (daily), prototypes, backup (daily, encrypted), security patches, test
```

## Deploy

Deploying needs a **private** GitHub repository and the repository secrets listed in
[docs/SECURITY.md](docs/SECURITY.md#setup). Pushing to `main` then:
- runs the tests
- backs up the database (encrypted)
- deploys the Worker and applies the schema (additive only)
- configures Cloudflare Access
- starts the first mission if there is none
- runs smoke and security checks against the live URL

If those checks fail, the Worker is rolled back automatically.

## Develop

```
npm ci
npm test                       # 38 tests, offline
npx tsx scripts/lab-demo.ts    # the lab's acceptance experiments (about 5 minutes)
```
