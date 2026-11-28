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
  `src/engine/supervisor.ts`, `src/worker/config.ts`, `docs/CONSTITUTION.md`, `.env*`, anything named `*secret*`.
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
- **Branch protection** is not available on a free private repository, so the rule that only the owner merges is
  enforced by the code that runs (no kernel job calls the merge or review API, and these scripts are protected) and by
  the publisher's refusal to push anywhere but a new `kernel/*` branch. Every kernel commit is authored by
  `invention-os-kernel`, so any change to main that did not come from the owner would be visible in the history.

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
