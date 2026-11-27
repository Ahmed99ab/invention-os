// Benchmark: does the engine do more than one good prompt?
// Arm A (baseline): one call asking the same model for solutions to the same mission.
// Arm B (engine): N full research cycles.
// Both arms are judged by the same deterministic checks against the same final evidence ledger.
import { policyText, parseJson } from '../agents/roles.js';
import { Engine } from '../engine/engine.js';
import { checkFeasibility } from '../engine/feasibility.js';
import { loadSeed, type MissionSeed } from '../engine/seed.js';
import { signature, similarity } from '../engine/search.js';
import { Supervisor } from '../engine/supervisor.js';
import type { ModelProvider } from '../models/provider.js';
import type { Store } from '../store/store.js';
import type { ResearchTools } from '../tools/research.js';
import type { Hypothesis } from '../types.js';
import { deterministicIds } from '../util.js';

export interface CycleSnapshot {
  cycle: number;
  verified_claims: number;
  refuted_claims: number;
  hypotheses_total: number;
  alive: number;
  blocked: number;
  rejected: number;
  best_composite: number | null;
  top3_mean_evidence: number | null;
  children_beating_parents: number;
  model_calls: number;
  usd: number;
}

export interface BenchmarkReport {
  mission: string;
  model: string;
  cycles: number;
  baseline: {
    ideas: { title: string; feasibility: string; reason: string }[];
    blocked: number; unverified: number; feasible: number; model_calls: number; usd: number;
  };
  engine: {
    per_cycle: CycleSnapshot[];
    beyond_baseline: { title: string; status: string; max_similarity_to_baseline: number }[];
    beyond_baseline_alive: number;
  };
  verdicts: { claim: string; holds: boolean; evidence: string }[];
}

const NOVEL = 0.35; // max token-set similarity under which an engine idea counts as absent from the baseline

async function runBaseline(provider: ModelProvider, seed: MissionSeed, missionForPolicy: Parameters<typeof policyText>[0]) {
  if ((provider.price[0] > 0 || provider.price[1] > 0) && missionForPolicy.policy.budget.usdPerDay <= 0)
    throw new Error(`${provider.name}/${provider.model} is a paid model and the mission budget is 0`);
  const system = `You are an expert consultant. Answer with JSON only.\n\n${policyText(missionForPolicy)}`;
  const user = `List up to 12 distinct, concrete solutions to the problem. For each give the platform capabilities it depends on as dot.separated keys.
Return {"solutions":[{"title","mechanism","required_capabilities":[...]}]}`;
  const r = await provider.chat({ system, user, maxTokens: 3000 });
  const parsed = parseJson<{ solutions: { title: string; mechanism: string; required_capabilities: string[] }[] }>(r.text);
  return { ideas: parsed.solutions ?? [], usd: r.usd };
}

async function snapshot(store: Store, missionId: string, cycle: number): Promise<CycleSnapshot> {
  const hyps = await store.hypotheses(missionId);
  const claims = await store.claims(missionId);
  const alive = hyps.filter(h => !['blocked', 'rejected', 'failed'].includes(h.status));
  const top = [...alive].sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0)).slice(0, 3);
  const byId = new Map(hyps.map(h => [h.id, h]));
  const beating = hyps.filter(h => h.parent_ids.length && h.scores.composite !== undefined &&
    h.parent_ids.every(p => (byId.get(p)?.scores.composite ?? 1) < h.scores.composite!)).length;
  const spent = await store.spent('1970-01-01', missionId);
  return {
    cycle,
    verified_claims: claims.filter(c => c.status === 'verified').length,
    refuted_claims: claims.filter(c => c.status === 'refuted').length,
    hypotheses_total: hyps.length,
    alive: alive.length,
    blocked: hyps.filter(h => h.status === 'blocked').length,
    rejected: hyps.filter(h => h.status === 'rejected').length,
    best_composite: top[0]?.scores.composite ?? null,
    top3_mean_evidence: top.length ? +(top.reduce((s, h) => s + (h.scores.evidence ?? 0), 0) / top.length).toFixed(3) : null,
    children_beating_parents: beating,
    model_calls: spent.calls,
    usd: +spent.usd.toFixed(6),
  };
}

export async function runBenchmark(opts: {
  store: Store; seed: MissionSeed; provider: ModelProvider; tools: ResearchTools; cycles: number; log?: (m: string) => void;
}): Promise<BenchmarkReport> {
  const log = opts.log ?? (() => {});
  deterministicIds(true);
  try { return await benchmarkInner(opts, log); } finally { deterministicIds(false); }
}

async function benchmarkInner(opts: Parameters<typeof runBenchmark>[0], log: (m: string) => void): Promise<BenchmarkReport> {
  const { store, seed, provider, tools, cycles } = opts;
  const mission = await loadSeed(store, seed);

  // Arm A: baseline.
  log('baseline: one prompt');
  const base = await runBaseline(provider, seed, mission);

  // Arm B: engine cycles.
  const engine = new Engine(store, new Supervisor(store, { default: provider }), tools, { cycleIntervalMs: 0, log });
  const per_cycle: CycleSnapshot[] = [];
  for (let c = 1; c <= cycles; c++) {
    await engine.startCycle(mission.id);
    for (let i = 0; i < 40; i++) {
      const due = await store.pendingEvents(10);
      if (!due.length || (due.every(e => e.type === 'cycle.start') && i > 0)) break;
      await engine.tick(1);
    }
    await store.db.run(`UPDATE events SET status='done' WHERE type='cycle.start' AND status='pending'`);
    per_cycle.push(await snapshot(store, mission.id, c));
    log(`cycle ${c}: ${JSON.stringify(per_cycle.at(-1))}`);
  }

  // Judge both arms against the same final ledger.
  const m = (await store.mission(mission.id))!;
  const claims = await store.claims(mission.id);
  const baselineIdeas = base.ideas.map(i => {
    const f = checkFeasibility({ required_capabilities: i.required_capabilities ?? [] }, claims, m);
    return { title: i.title, feasibility: f.status, reason: f.reason, sig: signature({ title: i.title, mechanism: i.mechanism, required_capabilities: i.required_capabilities ?? [] }) };
  });
  const hyps: Hypothesis[] = await store.hypotheses(mission.id);
  const beyond = hyps
    .map(h => ({ title: h.title, status: h.status, max_similarity_to_baseline: +Math.max(0, ...baselineIdeas.map(b => similarity(h.signature, b.sig))).toFixed(3) }))
    .filter(x => x.max_similarity_to_baseline < NOVEL);
  const aliveBeyond = beyond.filter(b => !['blocked', 'rejected', 'failed'].includes(b.status)).length;

  const first = per_cycle[0], last = per_cycle.at(-1)!;
  const count = (s: string) => baselineIdeas.filter(b => b.feasibility === s).length;
  const verdicts = [
    { claim: 'The engine produced surviving ideas the baseline did not', holds: aliveBeyond > 0, evidence: `${aliveBeyond} alive ideas with similarity < ${NOVEL} to every baseline idea` },
    { claim: 'Verified evidence grew across cycles', holds: !!first && last.verified_claims > first.verified_claims, evidence: `${first?.verified_claims} → ${last.verified_claims} verified claims` },
    { claim: 'Evolution produced children that outscored their parents', holds: last.children_beating_parents > 0, evidence: `${last.children_beating_parents} children beat all their parents` },
    { claim: 'The engine caught baseline ideas that rely on forbidden, paid or disproven capabilities', holds: count('blocked') > 0, evidence: `${count('blocked')} of ${baselineIdeas.length} baseline ideas blocked by the final ledger or policy` },
  ];

  return {
    mission: m.title, model: `${provider.name}/${provider.model}`, cycles,
    baseline: { ideas: baselineIdeas.map(({ sig, ...rest }) => rest), blocked: count('blocked'), unverified: count('unverified'), feasible: count('feasible'), model_calls: 1, usd: base.usd },
    engine: { per_cycle, beyond_baseline: beyond, beyond_baseline_alive: aliveBeyond },
    verdicts,
  };
}

export function reportMarkdown(r: BenchmarkReport, note: string): string {
  const row = (s: CycleSnapshot) => `| ${s.cycle} | ${s.verified_claims} | ${s.alive} | ${s.blocked} | ${s.rejected} | ${s.best_composite ?? '–'} | ${s.top3_mean_evidence ?? '–'} | ${s.children_beating_parents} | ${s.model_calls} | ${s.usd} |`;
  return `# Benchmark: ${r.mission}

Model: \`${r.model}\` · cycles: ${r.cycles}

> ${note}

## Verdicts

${r.verdicts.map(v => `- ${v.holds ? '✅' : '❌'} **${v.claim}** — ${v.evidence}`).join('\n')}

## Engine, per cycle

| Cycle | Verified claims | Alive | Blocked | Rejected | Best score | Top-3 evidence | Children > parents | Calls | USD |
|---|---|---|---|---|---|---|---|---|---|
${r.engine.per_cycle.map(row).join('\n')}

## Engine ideas absent from the baseline (${r.engine.beyond_baseline.length}, ${r.engine.beyond_baseline_alive} still alive)

${r.engine.beyond_baseline.map(b => `- ${b.title} (${b.status}, similarity ${b.max_similarity_to_baseline})`).join('\n') || '- none'}

## Baseline (1 call): ${r.baseline.ideas.length} ideas · ${r.baseline.feasible} feasible · ${r.baseline.unverified} unverified · ${r.baseline.blocked} blocked

${r.baseline.ideas.map(i => `- ${i.title} — ${i.feasibility}: ${i.reason}`).join('\n')}

## Caveats

- The engine spends many more calls than the baseline; compare per-call results, not just totals.
- Similarity is lexical (token overlap). Two ideas worded differently can be the same idea; read the lists.
- "Verified" means the quote was found in a fetched page, not that a human confirmed the interpretation.
`;
}
