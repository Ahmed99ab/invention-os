# Capability Verification Framework

The goal is not to claim that Invention OS is intelligent or autonomous. The goal is to prove it, one capability at a time.

## What it is

- **Inventory:** `verification/capabilities.json`. Every capability (current, intended, future) is a question: *can Invention OS actually do this independently?* Each has an objective acceptance criterion, an executable experiment, a baseline, a negative control and a grading rule, all written **before** testing.
- **Lock:** `verification/criteria.lock` holds the sha256 of every criterion and rule. A capability whose criterion changed after locking can never be VERIFIED, and `integrity.criteria_locked` turns FAILED.
- **Evidence:** raw records only. GitHub run records and logs, the autonomy grader's reports, compute-lab sandbox self-tests, backup restore tests, pull request and commit history, and the engine's own measurements (`GET /api/verification/evidence`, plain SQL: experiments, pre-registrations, test-split runs, costs, cycle records, claims).
- **Live probes:** every run attacks the system. Requests without credentials, each scoped token on routes it must not reach (including the kernel trying to record a grade), hostile patches to protected files, a secret scan with a planted fake key as its negative control, and a repository visibility check. Each probe has a positive control so that "refused" cannot come from a broken probe.
- **Grader:** `scripts/verify/grade.mjs`. Fixed rules, no model. `test/verify.test.ts` checks it against adversarial evidence: no evidence, one lucky run, broken streaks, assisted runs, a weakened criterion, late pre-registration, and runs of unknown origin.
- **Runs:** `.github/workflows/verify.yml`, daily and after every autonomy test, backup and compute-lab run. It runs as a separate `verifier` identity that can only read evidence and record a grade; nothing being graded can write a grade.
- **Dashboard:** the Capability Verification page shows each capability's status, why, independence, reliability, last verification date and history. A capability that drops from VERIFIED opens a `capability-regression` issue.

## Statuses

| Status | Meaning |
|---|---|
| VERIFIED | The experiment passed the required number of times on independent runs (for repeated tests, the most recent attempts in a row), every run was started by the system itself, and the criterion is unchanged since locking. |
| PARTIAL | Demonstrated, but not often enough, with a limitation, or with a run whose origin could not be shown to be the system's own. |
| FAILED | Tested, and the most recent attempt failed. Earlier passes stay in the history. |
| UNTESTED | No attempt yet, or no executable experiment exists yet. Code existing, an AI saying it works, or one handpicked example never counts. |

## Independence

A run counts as the system's own only if it was a cron run, a dispatch the engine recorded in its audit trail (within 3 minutes), a `workflow_run` chain, or a dispatch made during a scheduled kernel run. Anything else is **unknown**, because it may have been started by a person or by Claude Code, and it cannot make a capability VERIFIED.

## Rules for changes

- Only the owner changes the inventory, the lock, the grader and the evidence code. All are protected paths (`src/kernel/constitution.ts`), so the Evolution Kernel cannot change how it is graded.
- To add or change a criterion: edit `capabilities.json`, regenerate the lock, and say why in the commit. The change is visible in git history, and the history of every capability restarts from its new criterion.
- Every future improvement is evaluated by this framework. The measured-gain gate (an approved later phase) will require no regressions here.

<!-- control window 2026-11-29T04:02:48Z: deliberate commit during an autonomy window; the grader must mark the window assisted -->
