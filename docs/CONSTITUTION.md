# The Evolution Kernel's constitution

The Evolution Kernel keeps Invention OS running and improving without the owner or Claude Code defining each task.
This document states the limits it works inside. The limits are enforced in code (`src/kernel/constitution.ts`,
`scripts/kernel/`), by GitHub's permission model, and by tests (`test/kernel.test.ts`). Only the owner can change
any of these files: a kernel patch that touches them is refused before it is tested and again before it is published.

## What it does on its own

| Every 3 hours (`kernel.yml`, watch) | Once a day (watch + evolve) | Every Sunday (`kernel-drill.yml`) |
|---|---|---|
| Measures the GitHub Actions budget from the run records | Everything in watch | Injects three controlled failures and grades the kernel's response |
| Checks every workflow's latest run: failed, stuck, overdue | Whole-system weakness finder (architecture, code, tests, UX, intelligence, experiments, cost, anything else) | Posts the graded report as an issue labelled `kernel-drill` |
| Checks the engine: reachable, scheduler heartbeat, failed events, stalled experiments | Global benchmarking: public metadata of leading projects (names, licences, activity; no code copied) | |
| Applies the fixed repair playbook, within bounded retries | Turns findings into roadmap items through the existing Evolution Engine and its approval classes | |
| Turns code faults into a patch request | Writes, tests and proposes one development patch for the top patchable weakness | |

### Free AI providers (a permanent duty)

Besides Cloudflare Workers AI the router uses the free tiers of Groq, Google Gemini and (when a key is added)
OpenRouter, with price 0 and no payment method anywhere. Every daily evolve run discovers each provider's free chat
models and benchmarks new ones (and each model again after a week) on public, checkable tasks: reasoning, coding,
output format, reliability and speed. The router uses the best measured models per provider. When a provider says
its allowance is used up it cools down until the reset and the next approved provider takes over; with none left,
work is parked and resumes by itself. Ordinary work stops at 80% of each daily allowance, so the last 20% is kept
for the kernel's repairs. What each provider may receive is the owner's decision in `src/security/ai-policy.ts`:
Workers AI and Groq (approved 2026-11-28) get research and code; Gemini's free tier gets public material, source
code (owner-approved 2026-11-28) and research for all missions (owner-approved 2026-11-29), with the owner knowing
Google may use and review free-tier content; OpenRouter gets public material only. Secrets are stripped from every prompt that leaves Cloudflare.

### The accelerated autonomy test

`autonomy-test.yml` books a two-hour window (by default 00:10 UTC, right after the free AI allocation resets). The
engine's own 15-minute alarm then runs a fixed schedule (`AUTONOMY_PLAN` in `src/worker/heartbeat.ts`; only its
start time can be set through the API): inject three controlled faults (a drill workflow, a drill engine event, a
regression on a throw-away `drill/autonomy-*` branch), start the compute lab, two kernel watch runs and one evolve run,
a backup with its restoration test, and leave one job "missed" for the heartbeat to notice and start. Steps that need
the free AI model wait while the allocation is used up; nothing paid is ever used. The report grades all seven tests
from GitHub's and the engine's records, is posted as an issue labelled `autonomy-test`, and closes the window, which
restores normal scheduling (a window never closed expires after 26 hours). The weekly drill skips a week with a test.

### How every change is tested (incremental, event-driven; permanent)

This applies to all development and to every autonomous self-improvement cycle. The full two-hour run is never the
first reaction to a failure.

1. **Isolate and fix.** A failure is classified (the CI taxonomy and the grader's evidence name the failing step and
   its error) and fixed at its root cause.
2. **Unit and integration tests** for the failed capability (`npm test`; scheduling and time logic run on a virtual
   clock by moving the window's start, never by waiting).
3. **Targeted functional run**: `autonomy-test.yml` with `phase=schedule`, `pace=event` and `tests=auto` or a list.
   Event pace starts every independent step at once and each dependent step as soon as what it needs has finished
   (the inject job starts one kernel run that covers repair, the pull request and the weakness finder). The missed-job
   drill runs on a virtual clock: the target is due at the window start and the real detection logic checks it.
   Executions, model calls, sandboxes, security checks and acceptance criteria are exactly the same as in real time.
4. **Checkpoints with dependency-aware invalidation.** The grader stores each test's result with the commit it was
   graded on (`autonomy:results`). `tests=auto` reruns every failed, never-graded or assisted test, and every pass
   whose dependencies (`scripts/kernel/test-deps.json`) changed since; a pass on unchanged dependencies is reused.
   Only the grader writes results, only for the tests its window ran, and an assisted run is never stored as a pass.
5. **Fail fast.** The grader stops waiting as soon as a step that others depend on has failed and reports that step's
   error as the root cause of the dependent tests.
6. **Functional certification**: all seven tests at event pace (target 5 to 10 minutes, bounded by the real jobs' own run time).
7. **Certification is by evidence, not by time** (owner, 2026-11-28). When all seven functional tests pass
   independently (unattended, no assistance detected) on one commit, that commit is the verified baseline: it is
   backed up and tagged, and the next approved development phase may start. No dedicated two-hour waiting period
   blocks development.
8. **Real-time reliability is a separate claim**, verified passively from normal operation: the grader's stored
   results, the daily health report, the heartbeat's overdue checks, kernel incidents and backup restore tests. It
   stays marked PENDING until enough operational evidence exists, and accelerated or virtual-clock results are never
   reported as operational endurance. A dedicated real-time run (`pace=standard`) is required only for a capability
   that neither accelerated methods nor normal operation can validate, at most once per 20 hours, with the version
   frozen.

**Bounded retries (owner, 2026-11-28).** The grader classifies every failure: *resource* (a free quota, rate or size
limit), *capability* (the system did the task wrongly) or *harness* (the test machinery failed). The autopilot never
repeats an identical failure blindly: resource failures retry with backoff (2, 4, 8, 16 hours) and are escalated
after 4 in a row; capability and harness failures get one retry after 2 hours (the state a test needs may move on),
then run again only after a corrective change to a file that test depends on, and are escalated after 3 in a row.
Escalated tests wait for the owner and are shown on the dashboard banner, as is the functional certification.
Evidence of every attempt is kept in its report issue and run artifacts (90 days).

**Cloud autopilot.** Nothing in this method needs a person's computer or a live Claude Code session: the engine's
alarm (Cloudflare) runs the windows, GitHub Actions runs the jobs, and `autonomy-test.yml` books a `tests=auto`
event window every two hours by cron until every test has a valid pass. The report job then tags the verified
baseline (`baseline-<date>-<sha>`, the only tag it may push) and starts an encrypted backup with its restore test.
Results are on the dashboard (Kernel page, Capability verification) and in issues labelled autonomy-test.

Assistance is detected, not declared: a run counts as assisted if any commit reached main during the window, or any
run in it was started or re-run by a person (a run is the system's own only if GitHub's bot started it or it matches a
dispatch in the engine's audit trail). Targeted windows: at most twelve a day; aborted windows (a fault of the harness
itself) are not counted. Everything stays inside the free allowances: 0 SAR.

### The repair playbook

| Failure | Repair | Bound |
|---|---|---|
| Transient CI failure (network reset, 5xx, rate limit) | Re-run the failed jobs | Up to attempt 3; 2 repairs per failure signature |
| Stuck run (over 190 minutes) | Cancel it | 2 per signature |
| Engine unreachable | Dispatch a redeploy | 2 per signature |
| Scheduler heartbeat older than 45 minutes | Re-arm the alarm | 2 per signature |
| Failed engine events | Requeue once, then process | Each event is retried by the kernel at most once |
| Experiments stalled for 24 hours | Dispatch the compute lab | Only when the budget level is normal |
| Code fault (failing test, type error, crash) | Patch request: diagnosis from the log and the diff since the last green run on main | 1 patch per run, 3 per day, kernel model calls capped at 40 per day |
| Credentials, billing or quota, or anything no rule matches | None: escalated to the owner | Always |

A failure that comes back three times in seven days after being resolved is escalated instead of repaired again.
Everything escalated is collected in one open GitHub issue labelled `kernel-escalation`.

### How a code change happens

1. **watch** (read access, can re-run and dispatch workflows, no code write access) asks the engine's Engineer for a
   patch: complete new contents of at most 4 files, 60,000 characters.
2. **test** (no secrets, read-only token that is not left on disk) checks the patch with the guard built from main,
   runs the full test suite on the base branch, applies the patch, and runs the suite again.
3. **publish** (runs only if the guard passed and the tests pass after the patch) re-checks the patch, pushes a
   `kernel/*` branch and opens a pull request with the evidence. It never runs patch code.
4. **The owner merges or closes the pull request.** The kernel cannot merge, cannot push to main, and cannot approve.

A **repair** may not change any test: it must make the existing tests pass. A **development** patch must add or extend
a test that checks the change.

## What it may never do

- Merge its own pull requests or push to the main branch.
- Edit workflows, security, budgets, approval gates, autonomy levels or this constitution. Protected paths:
  `.github/`, `src/security/`, `src/evolution/policy.ts`, `src/kernel/constitution.ts`, `scripts/kernel/`,
  `scripts/machine-auth.sh`, `scripts/cf-*.sh`, `wrangler.toml`, `package.json`, `package-lock.json`,
  `src/engine/supervisor.ts`, `src/worker/config.ts`, `src/models/free.ts`, `docs/CONSTITUTION.md`, `.env*`, anything named `*secret*`.
- Run generated code in a job that holds secrets or write access.
- Activate anything that costs money, or exceed the free limits.
- Touch Najda or Telegram CRM resources.
- Present a prediction or simulation as a measured result.

## Independent enforcement

- **GitHub itself** refuses workflow-file changes pushed with the Actions token, so the kernel cannot change its own
  workflows even if every check in this repository failed.
- **Job permissions** are declared per job: only `publish` can write code, and only to a new branch; only `watch`
  can re-run workflows; `test` has no secrets.
- **The engine's machine identity** `kernel-runner` (an HMAC-derived token plus a Cloudflare Access service token
  created for each run and deleted at its end) can reach only the kernel routes, state and the evolution radar. It
  cannot change permissions, autonomy levels, budgets or approvals.
- **Branch protection** is not available on a free private repository, so "only the owner merges" rests on these
  layers instead (verified by `test/kernel.test.ts`):
  1. Only four jobs can write code: `kernel.yml` publish (pushes a new `kernel/*` branch and opens a pull request),
     `kernel-drill.yml` and `autonomy-test.yml` (each pushes only a throw-away `drill/*` branch) and `security-patches.yml` (merges Dependabot patch
     updates only, checked by the pull request's author and branch). No other workflow has write access.
  2. None of the kernel's code calls a merge or review API or pushes to main, and those scripts are protected paths.
  3. Workflow files cannot be changed with the Actions token (GitHub's own rule), so the kernel cannot give itself
     more rights or change what its jobs run.
  4. Approval is meaningless here: with no required reviews, an approval does not enable a merge, and GitHub does
     not let a pull request's author approve it. The "Allow GitHub Actions to create and approve pull requests"
     setting is needed only so the publisher can open its pull request.
  5. **Independent detection:** the daily health workflow (inline in the workflow file, out of the kernel's reach)
     raises an `integrity-alarm` issue if the main head was not pushed by a person (pushes made with a workflow token
     start no workflows, so they leave no push-triggered test run), if a kernel identity authored a commit on main,
     or if a kernel pull request was merged or approved by anyone but the owner.
  A rule that GitHub itself enforces before the fact (branch protection or rulesets) needs a paid plan (GitHub Pro).

## Spending

The budget is 0. Cloudflare's free plan and a GitHub account with no payment method stop at their limits instead of
charging. The real limit is GitHub Actions minutes (2,000 per month on a free private repository):

- The kernel measures use from the run records on every run and stores it in the engine.
- At 75% of the month (or when the projection exceeds the month) scheduled heavy runs (compute lab, evolution) are
  skipped by `scripts/kernel/budget-gate.sh`; at 90% even manual heavy runs are skipped and the kernel only watches.
- Kernel model calls go through the engine's supervisor (same free Workers AI pool, same cost ledger) with a daily cap.

## Changing the constitution

Only the owner changes these files, by a commit to main. The kernel may *propose* improvements to itself (for example
its weakness finder or chat), never to the files above, and never in a way that weakens a check.
