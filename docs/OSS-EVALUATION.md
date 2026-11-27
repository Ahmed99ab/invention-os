# Open-source evaluation

Written from prior knowledge; the GitHub API was not reachable from the build environment, so
maintenance and licence details are **unverified** and should be checked (the engine itself can run this
as a mission: `missions/_template.json` with repo capability claims).

Decision rule: adopt a project only if it does something the engine needs, runs inside the 0-budget
footprint (Workers + D1 + GitHub Actions), and costs less to integrate than to write.

| Project | What it is | Fit now | Decision |
|---|---|---|---|
| OpenEvolve | Open implementation of evolutionary code search (AlphaEvolve-style) with MAP-Elites/islands against an automatic evaluator | Needs a machine-checkable evaluator and many LLM calls | **Borrowed the idea** (MAP-Elites archive, mutation/crossover). Revisit for prototype-code optimisation on the Actions runner once a mission has an automatic metric. |
| DSPy | Declarative LM programs with prompt/few-shot optimisers (Python) | Needs labelled examples and a Python runtime | **Later.** Candidate for the self-improvement loop once enough approved/reverted method changes exist to train on. |
| CAMEL | Role-playing multi-agent framework (Python) | Overlaps with the role layer; adds a runtime the Worker can't host | **Not adopted.** Roles here are plain prompts with JSON contracts. |
| OpenHands | Autonomous coding agent with a Docker sandbox | Heavy; needs a container host and a strong (paid) model | **Not now.** Possible Engineer backend on the Actions runner after budget approval. |
| Graphiti | Temporal knowledge graph for agent memory (needs a graph DB) | Requires Neo4j/FalkorDB hosting | **Not adopted.** The D1 ledger already stores time-stamped, sourced claims. Revisit if multi-hop graph queries become a bottleneck. |
| Sakana AI Scientist | End-to-end ML paper generation pipeline | Built for ML experiments on GPUs; licence is reported to be a custom responsible-AI licence, not OSI | **Borrowed ideas only** (novelty check before ideation, automated reviewer). No code. |
| TextGrad | "Textual gradients" for optimising prompts and outputs | Same niche as DSPy | **Later**, as an alternative optimiser for method changes. |
| Optuna | Hyperparameter optimisation (TPE, pruning) | Useful for tuning numeric experiment parameters | **Later, cheap.** Add to the prototype runner when a mission needs parameter sweeps. |
| Claude Agent SDK | Agent harness for Claude models (tools, subagents, sandbox) | Good Engineer/Explorer backend; usage is paid | **Supported indirectly** via the Anthropic provider. Needs your budget approval. |
