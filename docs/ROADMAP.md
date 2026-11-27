# From engine core to Invention OS

Where each module of the long-term vision stands, and the next concrete step. "Built" means code with tests.

| Module | Built now | Next step |
|---|---|---|
| Command Center | `/api/state`: missions, metrics, approvals, activity, costs, queue, history | New UI (design thread) on the same API |
| Mission Control | Missions as data, policy, budget, gating, pause/resume, cycle history | Plain-language mission intake: Chief Scientist drafts the mission file, owner approves it |
| Agent Laboratory | 12 roles, every call metered per role, every decision logged with agent and rationale | Per-agent performance table (verified contributions per call) feeding System Evolution |
| Invention Tree | `/api/tree`: problem → hypotheses with mutation/crossover lineage → supporting/contradicting evidence → experiments | Interactive graph view |
| Experiment Laboratory | Gated experiments, fixed thresholds, sandboxed prototype runner, results backpropagated | Store run logs and versions per prototype; side-by-side comparison |
| Technology Radar | arXiv + GitHub search inside research | Scheduled radar mission per active mission; patents source |
| Knowledge Vault | Evidence ledger with quotes, sources, status; full JSON export | Full-text search (SQLite FTS5 works on D1); embeddings optional via Vectorize |
| Project Hub | Read-only repo inspection, projects scoped per mission | Attach the Telegram CRM and Najda repos; explicit cross-project sharing flag |
| Discovery Center | Verified claims and passed experiments trigger owner notifications | Discovery records with why-it-matters, limits, cost, next action; "convert to mission" |
| System Evolution | Method changes: proposed → approved → trial → adopted/reverted on metrics | Model cost-to-performance per role; strategy comparison across missions |
| Autonomy & recovery | Event queue with retries, budget deferral, cron, emergency stop | Multi-mission fairness in the scheduler |
| Long-term architecture | Provider-neutral models; SQL adapter (D1 or SQLite); plain-JSON export; CI tests | Numbered migrations; scheduled export to a second provider (backup); staging environment |

## Architectural weaknesses to fix early

1. **Single database provider.** D1 is the only store. Mitigation built: plain SQL + JSON export. Next: nightly export to a GitHub release or another bucket.
2. **Free-model quality caps research quality.** The engine is model-neutral, but debates on small models are shallow. A small approved budget for one critic role would raise quality most per riyal.
3. **Lexical verification.** Quote matching proves a source says something, not that it was understood. Add a second, independent model check for claims that block or unblock a hypothesis.
4. **Owner as the only experiment operator.** Live experiments wait for you. A consenting test-account pool would let more run safely.
