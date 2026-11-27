// Search over the hypothesis space:
//  - novelty / rejection memory (never re-propose a rejected idea unless its evidence changed)
//  - UCT (Monte Carlo tree search selection) over the hypothesis lineage tree
//  - MAP-Elites archive: best hypothesis per niche, so diversity survives selection pressure
import type { Claim, Hypothesis } from '../types.js';
import { jaccard, tokens } from '../util.js';

export function signature(h: Pick<Hypothesis, 'title' | 'mechanism' | 'required_capabilities'>): string {
  return [...tokens(`${h.title} ${h.mechanism} ${h.required_capabilities.join(' ')}`)].sort().join(' ');
}
export const similarity = (a: string, b: string) => jaccard(new Set(a.split(' ')), new Set(b.split(' ')));

/**
 * Returns the rejected/blocked hypothesis this candidate duplicates, or null.
 * A duplicate is allowed back in if any claim about its capabilities changed after it was rejected.
 */
export function duplicateOfRejected(candidateSig: string, caps: string[], archive: Hypothesis[], claims: Claim[], threshold = 0.6): Hypothesis | null {
  for (const old of archive) {
    if (!['rejected', 'blocked', 'failed'].includes(old.status)) continue;
    if (similarity(candidateSig, old.signature) < threshold) continue;
    const relevant = new Set([...caps, ...old.required_capabilities]);
    const newEvidence = claims.some(c => c.capability && relevant.has(c.capability) && c.updated_at > old.updated_at);
    if (!newEvidence) return old;
  }
  return null;
}

export function maxSimilarity(sig: string, others: Hypothesis[]): number {
  return others.reduce((m, o) => Math.max(m, similarity(sig, o.signature)), 0);
}

export function composite(s: Hypothesis['scores']): number {
  const n = (v: number | undefined, d = 0) => (v === undefined ? d : v);
  return +(
    0.35 * n(s.evidence) +
    0.20 * n(s.critique, 0.5) +
    0.15 * (n(s.feasibility, 3) / 5) +
    0.15 * (n(s.impact, 3) / 5) +
    0.10 * ((6 - n(s.cost, 3)) / 5) +
    0.05 * n(s.novelty, 0.5)
  ).toFixed(4);
}

/** UCT selection among frontier nodes. Unvisited nodes go first. */
export function uctSelect(frontier: Hypothesis[], c = Math.SQRT2, noveltyBonus = 0): Hypothesis | null {
  if (!frontier.length) return null;
  const N = frontier.reduce((s, h) => s + h.visits, 0) || 1;
  let best: Hypothesis | null = null, bestV = -Infinity;
  for (const h of frontier) {
    const v = h.visits === 0 ? Infinity : h.value_sum / h.visits + c * Math.sqrt(Math.log(N) / h.visits) + noveltyBonus * (h.scores?.novelty ?? 0.5) - (h.scores?.conventional ? noveltyBonus : 0);
    if (v > bestV) { bestV = v; best = h; }
  }
  return best;
}

/** Backpropagate a reward to a node and all its ancestors. Returns patches to persist. */
export function backprop(nodeId: string, reward: number, all: Hypothesis[]): Map<string, { visits: number; value_sum: number }> {
  const byId = new Map(all.map(h => [h.id, h]));
  const out = new Map<string, { visits: number; value_sum: number }>();
  const stack = [nodeId]; const seen = new Set<string>();
  while (stack.length) {
    const id = stack.pop()!; if (seen.has(id)) continue; seen.add(id);
    const h = byId.get(id); if (!h) continue;
    const cur = out.get(id) ?? { visits: h.visits, value_sum: h.value_sum };
    out.set(id, { visits: cur.visits + 1, value_sum: cur.value_sum + reward });
    stack.push(...h.parent_ids);
  }
  return out;
}

/** MAP-Elites: best hypothesis per niche among those still alive. */
export function elites(hyps: Hypothesis[]): Hypothesis[] {
  const best = new Map<string, Hypothesis>();
  for (const h of hyps) {
    if (['blocked', 'rejected', 'failed'].includes(h.status)) continue;
    const cur = best.get(h.niche);
    if (!cur || (h.scores.composite ?? 0) > (cur.scores.composite ?? 0)) best.set(h.niche, h);
  }
  return [...best.values()].sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0));
}
