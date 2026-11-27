# Benchmark: engine vs one prompt

Question it answers: does the engine produce better-evidenced and different results than simply asking
the same model once?

- **Arm A (baseline):** one call to the same model: "list up to 12 solutions", same mission, same policy text.
- **Arm B (engine):** N full research cycles (default 3).
- **Same judge for both:** every idea from both arms is checked by the same deterministic feasibility
  check against the same final evidence ledger. No model decides who wins.

Reported per cycle: verified/refuted claims, alive/blocked/rejected ideas, best score, mean evidence of the
top 3, children that outscored all their parents, calls, USD. Then four pass/fail verdicts:
surviving ideas absent from the baseline, evidence growth, evolution improving on parents, baseline ideas
the engine's evidence catches.

## Reproducibility

A live run saves a tape (`runs/<time>/tape.json`) with every model request and reply and every fetched page.
`--replay runs/<time>` reruns the whole benchmark from the tape with no model and no network, and must give
the same report. Ids are deterministic inside a benchmark run so replies replay exactly. This is enforced by
a test.

```
npm run build
OPENAI_BASE_URL=... OPENAI_API_KEY=... OPENAI_MODEL=... OPENAI_PRICE=0,0 node dist/scripts/benchmark.js missions/telegram-acquisition.json 3
node dist/scripts/benchmark.js missions/telegram-acquisition.json 3 --replay runs/<time>
```

## What has and hasn't been run

The harness is tested with the scripted offline agents only. Those runs use hand-written replies, so
their numbers say nothing about the engine's intelligence. They only show that the measurement and replay work.
No benchmark with a real model has been run yet.
