# Hypothesis and Simulation Lab: acceptance results (27 Nov 2026)

These are the acceptance runs for the lab (مختبر الفرضيات والمحاكاة). Every number below is **simulated**. Nothing here is
evidence about the real world until it is compared with real, consented observations. As of today none have been
recorded, so no prediction has been checked against reality yet (see section 7).

To reproduce: `npx tsx scripts/lab-demo.ts`. The full reports, with every parameter, its provenance, the sensitivity
table and the cost, are in `docs/lab-results/<name>.json` (a fresh run writes `runs/lab/`). The same spec and seed give byte-identical results; a test checks this.

Machine: the 4-core cloud sandbox, single-threaded Node 22. Model calls: 0. Money spent: $0.

## Summary

| # | Experiment | Verdict | Replications per arm | Simulated events | Compute |
|---|---|---|---|---|---|
| 1 | Human behaviour: 1 vs 4 messages a day (1,000 people, 14 days) | **Inconclusive** (rejected at the defaults, but it depends on 9 estimated parameters) | 10 | 20.3 M | 7 s |
| 2 | Telegram API: 50,000 messages, naive workers vs per-chat queue | **Supported** and robust | 5 | 18.5 M | 22 s |
| 3 | X: 3 vs 20 posts a day (14 days) | **Rejected** and robust; 20/day is also non-compliant | 10 | 38.8 M | 41 s |
| 4 | TikTok: Arabic vs English captions for a Saudi audience | **Supported** and robust, within the model's assumptions | 10 | 10.6 M | 32 s |
| 5 | Combined: lost-cat alert to 50,000 Telegram subscribers | **Supported**; weakens at range edges of 3 parameters | 5 | 80.1 M | 180 s |
| 6 | Optimisation: best campaign settings under spam and retention limits | 6 of 24 candidates feasible | 5 | | 1 s |

"Robust" means that moving each estimated or unknown parameter to both ends of its plausible range, one at a time,
never reversed the verdict. "Weakens" means that at a range edge the answer became uncertain, but it never reversed.

## 1. Human behaviour: message frequency

- **Hypothesis.** For an opted-in Arabic pet-lovers audience, four messages a day instead of one raises the share of
  people who act at least once in 14 days. The minimum effect, fixed in advance, is 3 points.
- **Result.**
  - Share who acted: 57.2% with one a day, 58.4% with four a day. The difference is +1.2 points, below the
    pre-registered minimum.
  - Retention collapses with four a day: 34.7% stay, against 87.1%.
  - The spam-report rate per message doubles, from 0.99% to 1.99%.
- **Verdict.** Inconclusive. At the default values the hypothesis is rejected. But fatiguePerDailyMsg, actBase,
  attentionMedian, spamFrequency and 5 other estimated coefficients can each make it "supported" within their ranges.
  The lab therefore refuses to call it.
- **What to measure first.**
  - The real per-message action rate (actBase).
  - The real fatigue from frequency (fatiguePerDailyMsg).
  - Both can come from two weeks of the owner's own channel analytics.
- **Robust takeaway.** More frequent messages did not meaningfully raise reach in any setting, and they cost
  retention in every setting.

## 2. Virtual Telegram API workload, 50,000 messages

**Platform model.** The limits are taken from the Telegram Bot FAQ (status `documented`, with quotes):
- 1 message a second per chat
- 20 a minute per group
- about 30 a second overall

Exceeding a limit returns 429 with retry_after. Latency, error rate and retry_after length are estimated.

| Strategy | 429 refusals | Requests | Time to deliver all | Throughput | Failed |
|---|---|---|---|---|---|
| 30 naive workers | 49,530 | 99,740 | 35.3 min | 23.6/s | 84 |
| Paced to the global limit | 121 | 50,270 | 30.9 min | 27.0/s | 0 |
| Per-chat queue (mirrors every documented window) | 24 | 50,180 | 31.0 min | 26.9/s | 0 |

**Verdict: supported.**
- The per-chat queue cuts 429 refusals by 99.95%, halves the requests sent, and finishes 4 minutes sooner with no
  failures.
- No parameter range reverses this.
- Pacing alone gets most of the benefit for one message per user. The per-chat queue matters once groups are involved,
  because then the 20-a-minute group limit binds (see test `lab: the virtual Telegram platform…`).

## 3. Virtual X experiment: posting frequency

- **Hypothesis.** Posting 20 times a day instead of 3 grows followers more over 14 days.
- **Result.**
  - Followers: 217.5 at 3 a day and 15.9 at 20 a day, from a start of 200.
  - The platform cap refused 42 posts, because the free-tier post limit of 17 a day is an estimated value.
  - Spam reports per 1,000 views: 14 at 3 a day and 401 at 20 a day.
- **Verdict: rejected, and robust.**
- **Compliance.** The lab also flags the 20-a-day arm as breaking X's automation rules (`bulk_unsolicited`), so it is
  excluded from recommendations whatever its numbers.
- **Unknowns.** Discovery (organic reach to non-followers) is proprietary. It is marked `unknown` and swept from 5 to
  2,000 impressions per post. The conclusion held across that range.

## 4. Virtual TikTok experiment: caption language

- **Hypothesis.** For a mostly Arabic-speaking Saudi audience, Arabic captions get at least 20% more engagement per
  impression than English captions.
- **Result.** Engagement per impression: 2.46% for English and 8.99% for Arabic.
- **Verdict: supported, and robust across 35 parameters.**
- **Important limit.** This result follows directly from two of the model's assumptions:
  - The audience is mostly Arabic-speaking (shareArabic, 60 to 98%).
  - A language mismatch halves relevance and costs attention (langMismatchPenalty).

  The simulation shows how big the effect is under those assumptions. It does not show that the assumptions are
  true. One week of A/B captions on the owner's own account would.

## 5. Combined human and platform experiment: a 50,000-subscriber lost-cat alert

**Question.** Should a time-sensitive alert, with a 30-minute value half-life, be:
- blasted to all 50,000 subscribers with naive workers, or
- sent only to the 32,310 interested subscribers through the per-chat queue?

| Arm | Delivered | Time to deliver all | 429s | Timely actions | Spam reports per message |
|---|---|---|---|---|---|
| Blast, naive | 49,920 | 35.3 min | 49,560 | 4,910 | 1.01% |
| Targeted, queued | 32,310 | 20.0 min | 17 | 5,330 | 0.63% |

**Verdict: supported.**
- Sending to 35% fewer people produced 8.6% more timely actions (95% CI +318 to +523), with 38% fewer spam reports
  per message.
- No parameter reversed this. At the edge of three ranges (actBase −3, safety 0.7, latency 50 ms) the 3-replication
  sensitivity runs could not separate the arms.

## 6. Optimisation

The lab searched 24 combinations of messages a day (1 to 4), quality (0.4, 0.7, 0.9) and targeting (all or
interested). It kept only those with spam reports ≤ 1.5% and retention ≥ 80%. The best feasible setting was **one a
day, high quality, interested subscribers only**, with 243 actions per 1,000 messages, 0.6% spam and 92% retention.
18 of the 24 settings broke a constraint, including every setting with more than one message a day.

## 7. Predictions against real observations

**Not done yet.** No real observations exist.
- The lab has never sent anything, by design.
- The owner's data has not been used, because the ~15k collected user IDs are excluded from outreach.

The mechanism is built and tested:
- `POST /api/lab/observations` accepts consented observations.
- `GET /api/lab/runs/:id` compares them with the predicted intervals.
- `calibrate()` fits a parameter to them and marks it `calibrated`.

The test `lab: calibration fits real observations…` checks this on a model with a known answer. The cheapest real
checks, in order of value:
1. Two weeks of the owner's channel analytics at the current posting frequency. This gives actBase,
   fatiguePerDailyMsg and openBase, and so settles experiment 1.
2. The bot's own delivery logs from the next real alert to opted-in subscribers: delivery times, 429s and retry_after.
   These calibrate latency and retry parameters for experiments 2 and 5.
3. A one-week Arabic vs English caption test on the owner's own account, for experiment 4.

## What the lab is and is not

**What it is:**
- Mechanisms with labelled parameters:
  - a discrete-event queue with documented rate limits
  - logistic choice models for people
  - preferential-attachment networks with independent-cascade spread
  - Monte Carlo replications with common random numbers
  - Welch comparison with a pre-registered minimum effect
  - one-at-a-time sensitivity over every estimated or unknown parameter
- No language model plays people or invents numbers.

**What it is not:**
- A model of any platform's ranking algorithm. Those are marked `unknown` and swept.
- A source of verified claims. The research engine stores simulation results as `hypothesis` claims, keeps the
  hypothesis "under test" and never notifies them as passed experiments.

**Platform values:**
- Telegram's limits, YouTube's quota, Discord's and Reddit's request limits are `documented` with quotes. The evolution
  radar re-checks those pages daily and flags a model when a quoted line disappears.
- X, TikTok, Instagram, Facebook and WhatsApp values are `estimated`, because the sandbox could not fetch their
  current docs. They should be confirmed once the deployment's research engine fetches those pages.
