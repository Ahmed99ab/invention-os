// Synthetic population: individuals drawn from explicit distributions, and responses from explicit choice models
// (random-utility / logistic choice, McFadden 1974; attention as a limited budget; fatigue with frequency).
// No language model plays these people. Every coefficient is a labelled parameter, so sensitivity analysis can
// show which unknowns a conclusion depends on, and calibration can replace estimates with observed rates.
import { P, type ParamSet } from './params.js';
import { Rng, logistic } from './rng.js';

export const TOPICS = ['pets', 'tech', 'shopping', 'news', 'religion_culture', 'sports', 'health', 'local_services'] as const;
export type Topic = typeof TOPICS[number];

export interface Person {
  id: number; lang: 'ar' | 'en'; region: 'SA' | 'gulf' | 'other';
  interests: Record<Topic, number>;   // sums to 1
  trust: number; spamSensitivity: number; privacyConcern: number;
  attention: number;                  // messages a day they can actually notice
  wtpUsd: number;                     // willingness to pay for a relevant offer
  degree: number;                     // contacts they can share with
}

/** Population mix and trait priors. Defaults describe a Saudi-majority Arabic-speaking audience; all are estimates. */
export const POPULATION_PARAMS: ParamSet = {
  shareArabic: P(0.85, 'estimated', { range: [0.6, 0.98], note: 'audience-specific; set from your own audience data' }),
  shareSaudi: P(0.75, 'estimated', { range: [0.4, 0.95] }),
  trustMean: P(0.45, 'estimated', { range: [0.3, 0.6] }),
  spamSensitivityMean: P(0.6, 'estimated', { range: [0.4, 0.8] }),
  privacyConcernMean: P(0.55, 'estimated', { range: [0.35, 0.75] }),
  attentionMedian: P(25, 'estimated', { range: [10, 60], note: 'messages noticed per day across all chats' }),
  wtpMedianUsd: P(3, 'estimated', { range: [1, 10] }),
  degreeMean: P(8, 'estimated', { range: [3, 20], note: 'contacts a person would plausibly share with' }),
  focusTopic: P(0, 'estimated', { note: 'index into TOPICS of the community focus (0 = pets)' }),
  focusWeight: P(0.35, 'estimated', { range: [0.15, 0.6], note: 'how strongly the audience leans to the focus topic' }),
};

export function makePopulation(n: number, rng: Rng, v: Record<string, number>): Person[] {
  const out: Person[] = [];
  const focus = TOPICS[Math.round(v.focusTopic) % TOPICS.length];
  for (let i = 0; i < n; i++) {
    const raw = TOPICS.map(t => rng.gamma(0.6) + (t === focus ? v.focusWeight * 3 * rng.next() : 0));
    const tot = raw.reduce((a, b) => a + b, 0);
    const interests = Object.fromEntries(TOPICS.map((t, j) => [t, raw[j] / tot])) as Record<Topic, number>;
    out.push({
      id: i, lang: rng.bernoulli(v.shareArabic) ? 'ar' : 'en',
      region: rng.bernoulli(v.shareSaudi) ? 'SA' : rng.bernoulli(0.5) ? 'gulf' : 'other',
      interests, trust: rng.beta(v.trustMean, 8), spamSensitivity: rng.beta(v.spamSensitivityMean, 8), privacyConcern: rng.beta(v.privacyConcernMean, 8),
      attention: rng.lognormal(Math.log(v.attentionMedian), 0.6), wtpUsd: rng.lognormal(Math.log(v.wtpMedianUsd), 0.9),
      degree: Math.max(1, rng.poisson(v.degreeMean)),
    });
  }
  return out;
}

export interface Stimulus {
  topic: Topic; lang: 'ar' | 'en' | 'both';
  solicited: boolean;            // the person opted in to hear from the sender
  perDay: number;                // messages a day from this sender
  familiarity: number;           // 0..1 how well recipients know the sender
  asksPersonalData: boolean;
  priceUsd?: number;             // for adoption / purchase decisions
  quality: number;               // 0..1 craft of the message (clarity, usefulness)
}

/** Choice-model coefficients. Signs follow the literature; magnitudes are estimates until calibrated. */
export const RESPONSE_PARAMS: ParamSet = {
  openBase: P(-1.2, 'estimated', { range: [-2, -0.4] }),
  openRelevance: P(4.0, 'estimated', { range: [2, 6] }),
  openTrust: P(1.2, 'estimated', { range: [0.4, 2] }),
  openFamiliarity: P(1.0, 'estimated', { range: [0.3, 1.8] }),
  langMismatchPenalty: P(1.5, 'estimated', { range: [0.5, 2.5] }),
  fatiguePerDailyMsg: P(0.25, 'estimated', { range: [0.1, 0.5] }),
  actBase: P(-4.5, 'estimated', { range: [-6, -3], note: 'puts action per opened message in the low single-digit to ~15% range typical of community posts' }),
  actRelevance: P(3.5, 'estimated', { range: [2, 5] }),
  actQuality: P(1.5, 'estimated', { range: [0.5, 2.5] }),
  actPrivacy: P(2.0, 'estimated', { range: [1, 3], note: 'penalty when personal data is asked' }),
  spamBase: P(-4.0, 'estimated', { range: [-5, -3] }),
  spamUnsolicited: P(3.0, 'estimated', { range: [2, 4.5], note: 'unsolicited messages are the main driver of spam reports' }),
  spamSensitivity: P(2.0, 'estimated', { range: [1, 3] }),
  spamFrequency: P(0.35, 'estimated', { range: [0.15, 0.6] }),
  spamRelevance: P(2.5, 'estimated', { range: [1, 4] }),
  shareBase: P(-4.0, 'estimated', { range: [-5, -3] }),
  shareRelevance: P(3.0, 'estimated', { range: [1.5, 4.5] }),
  shareQuality: P(1.5, 'estimated', { range: [0.5, 2.5] }),
};

export interface Response { seen: boolean; opened: boolean; acted: boolean; reportedSpam: boolean; shared: boolean; paid: boolean }

export function respond(p: Person, s: Stimulus, v: Record<string, number>, rng: Rng, othersPerDay = 20): Response {
  const load = othersPerDay + s.perDay;
  const seen = rng.bernoulli(Math.min(1, p.attention / load));
  if (!seen) return { seen, opened: false, acted: false, reportedSpam: false, shared: false, paid: false };
  const langOk = s.lang === 'both' || s.lang === p.lang;
  const rel = Math.min(1, p.interests[s.topic] * TOPICS.length / 3) * (langOk ? 1 : 0.5);
  const fatigue = v.fatiguePerDailyMsg * Math.max(0, s.perDay - 1);
  const opened = rng.bernoulli(logistic(v.openBase + v.openRelevance * rel + v.openTrust * (p.trust - 0.5) + v.openFamiliarity * s.familiarity - (langOk ? 0 : v.langMismatchPenalty) - fatigue));
  const reportedSpam = rng.bernoulli(logistic(v.spamBase + (s.solicited ? 0 : v.spamUnsolicited) + v.spamSensitivity * (p.spamSensitivity - 0.5) + v.spamFrequency * s.perDay - v.spamRelevance * rel));
  if (!opened) return { seen, opened, acted: false, reportedSpam, shared: false, paid: false };
  const acted = !reportedSpam && rng.bernoulli(logistic(v.actBase + v.actRelevance * rel + v.actQuality * s.quality - (s.asksPersonalData ? v.actPrivacy * p.privacyConcern : 0) + (p.trust - 0.5)));
  const shared = acted && rng.bernoulli(logistic(v.shareBase + v.shareRelevance * rel + v.shareQuality * s.quality));
  const paid = acted && s.priceUsd !== undefined && p.wtpUsd >= s.priceUsd;
  return { seen, opened, acted, reportedSpam, shared, paid };
}
