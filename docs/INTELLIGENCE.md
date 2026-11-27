# Intelligence layer: what is built, how it is measured, what comes next

Rule: a technique stays only if it measurably helps within the free budget. Every module below can be
switched or tuned through the strategy library, and the benchmark / internal research loop measures it.

## Research techniques

| Technique | Status | Where | How it is measured |
|---|---|---|---|
| Monte Carlo tree search (UCT) | Built | `search.ts uctSelect`, backprop on scores and experiment results | `uctC` is a strategy parameter; the internal loop benchmarks variants |
| Evolutionary computation | Built | `engine.evolve` mutation + crossover | children that beat all parents (benchmark) |
| MAP-Elites / quality-diversity | Built | `search.ts elites`, niches per mission | unique ideas per 10 calls |
| Program synthesis | Built (small) | Engineer role writes sandboxed test programs | prototypes run / passed |
| Bayesian optimisation | Not yet | Planned for strategy search once ≥10 benchmark results exist (too few points before that to beat random proposals) | — |
| Graph-based knowledge discovery | Partial | `/api/tree` (problem → hypotheses → evidence → experiments); memory search | — |
| Cross-domain analogical reasoning | Built | Cross-Domain agent with forced distant fields (`DISTANT_DOMAINS`, deterministic sampling) | unique vs other arms |
| Automated hypothesis generation | Built | Inventor + Cross-Domain, blind to each other | feasible per 10 calls |
| Adversarial scientific validation | Built | Devil's Advocate on a different model than the Inventor; judge; deterministic feasibility proofs | rejected/blocked with proofs |
| Meta-learning | Built (first form) | Strategy library + internal research loop; method changes on trial | strategy wins in independent runs |
| Adaptive inference allocation | Built | Value-of-information gap ordering; tier routing per role; call caps | verified claims per 10 calls |

## Requested capabilities

| Capability | Status | Implementation |
|---|---|---|
| Novelty detector | Built | Conventional answer set generated once per mission; ideas close to it are flagged and lose selection weight |
| Uncertainty detector | Built | Missing or assumption-only capabilities open research questions automatically; ranked by value of information |
| Adaptive stopping | Built | Gaps closed after N failed attempts; weak lineages pruned; mission pauses after N no-progress cycles and notifies you |
| Two research loops | Built | External: missions. Internal: the Evolution engine (daily) plus a weekly strategy benchmark; a strategy needs 2 independent wins and is then adopted automatically under the default autonomy policy (owner can require approval) |
| Versioned strategy library | Built | `strategies` table, versions, clamped parameters, history of benchmark results |
| Bottleneck intelligence | Built (as VOI) | Research goes to the gap that the most valuable live ideas depend on |
| Sleeping hypotheses | Partial | Blocked/rejected ideas are kept with proofs and come back automatically when evidence about their capabilities changes. Next: re-check sleeping ideas when a new tool/model joins the pool |
| Failure intelligence | Partial | Every failure keeps reason, proof chain and source; searchable in memory. Next: structured failure taxonomy |
| Intelligence tournament | Built | Three-arm benchmark at equal call budgets; same harness compares strategies and models |
| Blind spot detector | Built | Structural pass (uncovered niches, unverified assumptions behind live ideas) + a critic pass; each blind spot becomes a research question tagged origin=blind_spot so its yield is measurable |
| Serendipity / cross-project intelligence | Built (first form) | Verified evidence from projects that share is matched to other projects' open questions and needed capabilities; carried over with quote and source; recorded as connections |
| Counterfactual reasoning | Next | Planned: Chief Scientist reformulates the problem when the mission stalls, before the adaptive stop |
| Autonomous tool builder | Next | The Engineer already writes sandboxed programs; promoting validated ones into reusable tools is next |

## Deep research

| Requirement | Status |
|---|---|
| Multi-step, recursive research with follow-up of references | Built (`deepResearch`, `researchHops`) |
| Parallel search across sources | Built: docs, arXiv + OpenAlex + Semantic Scholar (free, merged, de-duplicated), GitHub |
| Connected project repos | Built: dossiers of Najda and Telegram CRM; live GitHub reading if a read-only token is added |
| Research memory search | Built: `/api/search`, and memory is fed into each research question |
| Evidence extraction and verification | Built: quotes must appear verbatim in fetched text |
| Contradiction detection | Built: opposite verified claims raise a flag and a new question |
| Source quality | Built: prior by source type, citations and stars; used for ranking only |
| Caching / de-duplication | Built: tool results cached 72 h in the database; sources de-duplicated by URL and content hash |
| General web search (SearXNG) | Not yet: needs a hosted instance (public instances are unreliable and often block bots); free hosting options to be evaluated |
| Patents | Built: USPTO PatentsView (free key) prior-art check on the top ideas each cycle; closest patents stored on the idea and lower its novelty. Live API format unverified from this sandbox |
| Semantic (embedding) search | Not yet: Workers AI embeddings + Vectorize have free tiers; add once memory is large enough to need it |

## Evolution engine

| Part | Status |
|---|---|
| Radar: Workers AI catalogue, free OpenRouter models, recent GitHub repos, research-method papers | Built (daily, GitHub Actions) |
| Model evaluation graded by code (evidence fidelity, refusing unsupported claims, adversarial critique, JSON contract, Arabic) | Built |
| Self-assessment and proposals (max 3 per run, roadmap capped at 15, duplicates dropped, generic-assistant drift rejected) | Built |
| Tiered autonomy (auto for free models, bounded strategy, short instructions; approval for features, architecture, permissions, spend) | Built; owner-editable, floor enforced in code |
| Releases, automatic rollback on model failures, audit log | Built |
| Autonomous code changes (writing and deploying new features by itself) | Not built: feature proposals go to the roadmap for approval; implementing them still needs a developer session |
