# Architecture

## Loop

Each stage is one event in the `events` table. The cron trigger (every 15 min) processes up to 4 due
events. An idle mission has no due events and costs nothing.

```
cycle.start → analyze → research → ideate → feasibility → debate → score → evolve → plan_experiments → consolidate
                                                                                                         │
       experiment.result / approval.decided (from you or the runner) ──────── new evidence ──────────────┘ next cycle
```

| Stage | Agent(s) | Model calls | Deterministic part |
|---|---|---|---|
| analyze | Explorer (project inspection, once per repo), Chief Scientist | 1 (+1 per new repo) | gap de-duplication |
| research | Protocol Researcher | 1 per seed claim checked (max 4) + 2 per gap (max 3) | quote must appear in fetched text |
| ideate | Inventor, Cross-Domain, in parallel and blind to each other | 2 | rejection-memory filter, novelty score |
| feasibility | none | 0 | capability vs. ledger vs. policy, proof chain |
| debate | Devil's Advocate, Inventor, Chief Scientist | 2 per round + 1 | fatal & unanswered → rejected |
| score | Economist | 1 | composite score, UCT backprop |
| evolve | Evolution | 1 | UCT selection, MAP-Elites mate from another niche |
| plan_experiments | Experiment agent | 1 per top hypothesis (max 2) | approval gating by kind |
| consolidate | Memory, Supervisor (every N cycles) | 1–2 | infeasibility report, trial evaluation, notification |

About 15–25 calls per cycle with the defaults. The cap is `maxModelCallsPerCycle` (40).

## Composite score

`0.35·evidence + 0.20·debate + 0.15·feasibility + 0.15·impact + 0.10·(low cost) + 0.05·novelty`.
Evidence and novelty are computed, not asked for. Model ratings are ordinal 1–5 with a rationale and are
never presented as probabilities.

## Safety and policy are structural

The mission's `forbiddenCapabilities` (mass messaging, using the collected ID list for outreach, bypassing
privacy or anti-spam, account farming) block a hypothesis in code, regardless of what any agent argues.
`paidCapabilities` are blocked at budget 0. Live and prototype experiments need your approval. The repo
inspector only reads. The notifier only writes to your own chat.

## Known limits (honest)

- **Free-tier model quality.** Workers AI's free daily allocation is small and the open models there are
  weaker at strict JSON and adversarial critique than frontier models. Expect a few cycles per day for free.
  `ROLE_ROUTES` lets you put one role (e.g. Devil's Advocate) on a stronger model once you approve a budget.
- **Worker CPU limits.** The free plan limits CPU time per invocation. Network waits don't count, but
  parsing large pages does, so pages are truncated and each tick runs few events. If CPU errors appear,
  lower the tick size or move heavy parsing to the GitHub Action.
- **Prototypes can't run inside the Worker.** They run on GitHub Actions (free for public repos; private
  repos have a monthly free-minutes quota). That machine is disposable; the child process gets no secrets.
- **Verification is lexical.** A quote match proves the source says the words, not that the model read
  them correctly. The Devil's Advocate and your review of the ledger remain the second check.
- **Live Telegram experiments need you.** The engine designs them and waits for approval; you (or a
  consenting test account) run them and report results through the API or dashboard.

## Not verified from this build environment

Network access here was restricted: Telegram docs, arXiv and the GitHub API were unreachable. So the
Telegram seed claims are unverified assumptions with the URLs where the first deployed cycle will check
them, and the open-source review is from prior knowledge. Free-tier numbers should be checked on
Cloudflare's pricing pages before relying on them.
