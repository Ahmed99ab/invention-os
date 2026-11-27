// Research strategy: the engine's tunable algorithm parameters. Versioned in the `strategies` table;
// the internal research loop proposes variants, benchmarks them against the active one, and a human
// approves adoption. Nothing here is hard-coded per mission.
export interface StrategyParams {
  hypothesesPerCycle: number;     // ideas generated per cycle (split between inventor and cross-domain)
  debateRounds: number;           // adversarial rounds before judgement
  uctC: number;                   // exploration constant for tree search
  noveltyBonus: number;           // extra selection weight for novel (non-conventional) lineages
  conventionalThreshold: number;  // similarity to the conventional set above which an idea is flagged conventional
  crossDomainSamples: number;     // distant fields forced into each cross-domain prompt
  maxGapsPerCycle: number;        // research questions investigated per cycle (highest value of information first)
  researchHops: number;           // deep research: follow-up rounds per question (plan, gather, read, follow references)
  gapMaxAttempts: number;         // after this many unresolved attempts a gap is marked unresolvable
  stallCycles: number;            // consecutive no-progress cycles before the mission pauses itself
  pruneVisits: number;            // evaluations after which a weak lineage is pruned...
  pruneValue: number;             // ...if its mean value stays below this
}

export const DEFAULT_STRATEGY: StrategyParams = {
  hypothesesPerCycle: 6, debateRounds: 1, uctC: Math.SQRT2, noveltyBonus: 0.2, conventionalThreshold: 0.4,
  crossDomainSamples: 3, maxGapsPerCycle: 3, researchHops: 2, gapMaxAttempts: 2, stallCycles: 3, pruneVisits: 4, pruneValue: 0.35,
};

/** Bounds keep proposed variants sane; the internal loop clamps every proposal into them. */
export const STRATEGY_BOUNDS: Record<keyof StrategyParams, [number, number]> = {
  hypothesesPerCycle: [2, 12], debateRounds: [1, 3], uctC: [0.2, 3], noveltyBonus: [0, 1], conventionalThreshold: [0.2, 0.8],
  crossDomainSamples: [1, 6], maxGapsPerCycle: [1, 6], researchHops: [1, 4], gapMaxAttempts: [1, 5], stallCycles: [2, 8], pruneVisits: [2, 12], pruneValue: [0.1, 0.6],
};

export function clampStrategy(p: Partial<StrategyParams>): StrategyParams {
  const out = { ...DEFAULT_STRATEGY };
  for (const k of Object.keys(DEFAULT_STRATEGY) as (keyof StrategyParams)[]) {
    const v = Number(p[k]);
    if (Number.isFinite(v)) { const [lo, hi] = STRATEGY_BOUNDS[k]; out[k] = Math.min(hi, Math.max(lo, v)); }
  }
  for (const k of ['hypothesesPerCycle', 'debateRounds', 'crossDomainSamples', 'maxGapsPerCycle', 'researchHops', 'gapMaxAttempts', 'stallCycles', 'pruneVisits'] as const) out[k] = Math.round(out[k]);
  return out;
}

/** Fields far from most business problems; sampled to force genuinely cross-domain analogies. */
export const DISTANT_DOMAINS = [
  'epidemiology', 'ant colony foraging', 'immune system signalling', 'mycelium networks', 'queueing theory', 'auction design',
  'supply-chain logistics', 'aviation safety checklists', 'game design reward loops', 'library science', 'seed dispersal ecology',
  'radio propagation', 'crystal growth', 'traffic engineering', 'tournament design', 'citizen science', 'open-source governance',
  'lighthouse and beacon systems', 'carpooling markets', 'disaster response triage', 'mutual aid societies', 'pharmacovigilance',
  'birdsong learning', 'urban wayfinding', 'peer review', 'cooperative banking', 'beekeeping', 'error-correcting codes',
  'museum exhibit design', 'wildlife corridor planning',
];

/** Deterministic sample (same mission and cycle give the same fields) so runs stay reproducible. */
export function sampleDomains(seed: string, k: number): string[] {
  let h = 2166136261; for (const c of seed) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const pool = [...DISTANT_DOMAINS], out: string[] = [];
  while (out.length < k && pool.length) { h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0; out.push(pool.splice(h % pool.length, 1)[0]); }
  return out;
}
