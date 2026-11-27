// Social network and information spread: preferential-attachment graph (Barabási–Albert) and the independent
// cascade model (Kempe, Kleinberg & Tardos 2003), with share probabilities coming from the population model.
import { Rng } from './rng.js';

export function preferentialAttachment(n: number, m: number, rng: Rng): number[][] {
  const adj: number[][] = Array.from({ length: n }, () => []);
  const targets: number[] = [];
  for (let i = 0; i < Math.min(n, m + 1); i++) for (let j = 0; j < i; j++) { adj[i].push(j); adj[j].push(i); targets.push(i, j); }
  for (let i = m + 1; i < n; i++) {
    const chosen = new Set<number>();
    while (chosen.size < m) chosen.add(targets[rng.int(targets.length)]);
    for (const j of chosen) { adj[i].push(j); adj[j].push(i); targets.push(i, j); }
  }
  return adj;
}

/** Returns who was reached, in rounds, given seeds and a per-person share probability. */
export function independentCascade(adj: number[][], seeds: number[], shareProb: (i: number) => number, rng: Rng, maxRounds = 20) {
  const reached = new Uint8Array(adj.length); let frontier = seeds.filter(s => s < adj.length);
  for (const s of frontier) reached[s] = 1;
  const perRound: number[] = [frontier.length];
  for (let r = 0; r < maxRounds && frontier.length; r++) {
    const next: number[] = [];
    for (const u of frontier) { const p = shareProb(u); for (const v of adj[u]) if (!reached[v] && rng.bernoulli(p)) { reached[v] = 1; next.push(v); } }
    perRound.push(next.length); frontier = next;
  }
  return { total: reached.reduce((a, b) => a + b, 0), perRound };
}
