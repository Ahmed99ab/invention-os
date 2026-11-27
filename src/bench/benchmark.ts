// Three-arm benchmark ("intelligence tournament") at an equal model-call budget, same models, same mission:
//   single_prompt      repeated one-shot prompts (each sees earlier titles, so it is a strong baseline)
//   multi_agent_cycle  independent single research cycles, each on a fresh memory
//   evolutionary       consecutive cycles on one persistent memory, with sandboxed prototype execution
// All arms are judged by the same deterministic checks against one common evidence ledger.
import { parseJson, policyText } from '../agents/roles.js';
import { Engine } from '../engine/engine.js';
import { checkFeasibility } from '../engine/feasibility.js';
import { signature, similarity } from '../engine/search.js';
import { loadSeed, type MissionSeed } from '../engine/seed.js';
import { DEFAULT_STRATEGY, type StrategyParams } from '../engine/strategy.js';
import { Supervisor } from '../engine/supervisor.js';
import type { ModelProvider } from '../models/provider.js';
import { ModelPool, type ModelSpec } from '../models/router.js';
import type { SqlDb } from '../store/sql.js';
import { Store } from '../store/store.js';
import type { ResearchTools } from '../tools/research.js';
import type { Claim, Mission } from '../types.js';
import { deterministicIds } from '../util.js';

export type ArmKind = 'single_prompt' | 'multi_agent_cycle' | 'evolutionary';

export interface Idea { title: string; mechanism: string; caps: string[]; sig: string }
export interface ArmRaw {
  arm: ArmKind; calls: number; tokens: number; usd: number; cycles: number;
  ideas: Idea[]; claims: Claim[]; prototypes: { ran: number; passed: number; invalid: number };
}
export interface ArmScore {
  arm: ArmKind; calls: number; tokens: number; usd: number; cycles: number;
  ideas: number; unique_vs_other_arms: number; conventional: number;
  feasible: number; unverified: number; blocked: number;
  verified_claims_found: number; mean_idea_evidence: number;
  prototypes_ran: number; prototypes_passed: number;
  per_10_calls: { unique: number; feasible: number; verified_claims: number };
}
export interface BenchmarkReport {
  mission: string; models: string[]; budget_calls: number; strategy: StrategyParams;
  arms: ArmScore[]; best: Record<string, ArmKind | 'tie'>; ideas: Record<string, { title: string; status: string }[]>;
}

export interface BenchOptions {
  newDb: () => SqlDb;             // a fresh database per memory (the multi-agent arm needs several)
  schema: string;
  seed: MissionSeed;
  models: ModelSpec[];
  tools: ResearchTools;
  budgetCalls: number;
  strategy?: Partial<StrategyParams>;
  arms?: ArmKind[];
  runPrototype?: (code: string) => Promise<{ passed: boolean; metric_value: number | null }>;
  log?: (m: string) => void;
}

const NOVEL = 0.35, SAME = 0.6;

/** Counts every model call of an arm, so the budget is enforced on real calls. */
function counted(models: ModelSpec[]) {
  const c = { calls: 0, tokens: 0, usd: 0 };
  const wrap = (p: ModelProvider): ModelProvider => ({ ...p, async chat(req) { const r = await p.chat(req); c.calls++; c.tokens += r.tokensIn + r.tokensOut; c.usd += r.usd; return r; } });
  return { c, models: models.map(m => ({ ...m, provider: wrap(m.provider) })) };
}

function dedupe(ideas: Idea[]) {
  const out: Idea[] = [];
  for (const i of ideas) if (!out.some(o => similarity(o.sig, i.sig) >= SAME)) out.push(i);
  return out;
}
const idea = (t: string, m: string, caps: string[] = []): Idea => ({ title: String(t), mechanism: String(m), caps, sig: signature({ title: String(t), mechanism: String(m), required_capabilities: caps }) });

async function freshStore(o: BenchOptions, strategy: StrategyParams) {
  const store = new Store(o.newDb());
  await store.migrate(o.schema);
  await store.addStrategy({ name: 'benchmark', params: strategy, status: 'active' });
  return store;
}

async function runSinglePrompt(o: BenchOptions, mission: Mission): Promise<ArmRaw> {
  const { c, models } = counted(o.models);
  const free = models.filter(m => m.provider.price[0] === 0 && m.provider.price[1] === 0);
  const p = (free.find(m => m.tier === 'large') ?? free[0])?.provider;
  if (!p) throw new Error('no free model for the single-prompt arm');
  const ideas: Idea[] = [];
  while (c.calls < o.budgetCalls) {
    const r = await p.chat({
      system: `You are an expert consultant. Answer with JSON only.\n\n${policyText(mission)}`,
      user: `List up to 12 distinct, concrete solutions to the problem. For each give the platform capabilities it depends on as dot.separated keys.${ideas.length ? `\nAlready listed (give different ones): ${ideas.map(i => i.title).join('; ')}` : ''}
Return {"solutions":[{"title","mechanism","required_capabilities":[...]}]}`,
      maxTokens: 3000,
    });
    try { for (const s of parseJson<{ solutions: any[] }>(r.text).solutions ?? []) ideas.push(idea(s.title, s.mechanism, s.required_capabilities ?? [])); } catch { /* a malformed reply still costs a call */ }
  }
  return { arm: 'single_prompt', ...c, cycles: 0, ideas: dedupe(ideas), claims: [], prototypes: { ran: 0, passed: 0, invalid: 0 } };
}

async function cycleOnce(engine: Engine, store: Store, missionId: string) {
  await engine.startCycle(missionId);
  for (let i = 0; i < 40; i++) {
    const due = await store.pendingEvents(10);
    if (!due.length || (due.every(e => e.type === 'cycle.start') && i > 0)) break;
    await engine.tick(1);
  }
  await store.db.run(`UPDATE events SET status='done' WHERE status IN ('pending','deferred')`);
}

async function runPrototypes(o: BenchOptions, store: Store, missionId: string) {
  const res = { ran: 0, passed: 0, invalid: 0 };
  if (!o.runPrototype) return res;
  for (const a of await store.list<any>('artifacts', "mission_id=? AND kind='prototype'", [missionId])) {
    const r = await o.runPrototype(a.content);
    res.ran++; if (r.passed) res.passed++; if (r.metric_value === null) res.invalid++;
  }
  return res;
}

async function runEngineArm(o: BenchOptions, arm: 'multi_agent_cycle' | 'evolutionary', strategy: StrategyParams): Promise<ArmRaw> {
  const { c, models } = counted(o.models);
  const ideas: Idea[] = [], claims: Claim[] = [];
  const protos = { ran: 0, passed: 0, invalid: 0 };
  let cycles = 0, store: Store | null = null, missionId = '';
  const collect = async () => {
    for (const h of await store!.hypotheses(missionId)) ideas.push(idea(h.title, h.mechanism, h.required_capabilities));
    claims.push(...(await store!.claims(missionId)).filter(cl => cl.status === 'verified' || cl.status === 'refuted'));
    const p = await runPrototypes(o, store!, missionId);
    protos.ran += p.ran; protos.passed += p.passed; protos.invalid += p.invalid;
  };
  while (c.calls < o.budgetCalls && cycles < 12) {
    if (!store || arm === 'multi_agent_cycle') {
      if (store) await collect();
      store = await freshStore(o, strategy);
      missionId = (await loadSeed(store, JSON.parse(JSON.stringify(o.seed)))).id;
    }
    const remaining = o.budgetCalls - c.calls;
    const m = (await store.mission(missionId))!;
    await store.update('missions', missionId, { policy: { ...m.policy, budget: { ...m.policy.budget, maxModelCallsPerCycle: Math.min(m.policy.budget.maxModelCallsPerCycle, remaining) } } });
    const engine = new Engine(store, new Supervisor(store, new ModelPool(models, store)), o.tools, { cycleIntervalMs: 0 });
    const before = c.calls;
    await cycleOnce(engine, store, missionId);
    cycles++;
    o.log?.(`${arm} cycle ${cycles}: ${c.calls} calls`);
    if (c.calls === before) break;   // nothing could run (quota) — stop rather than spin
  }
  if (store) await collect();
  return { arm, ...c, cycles, ideas: dedupe(ideas), claims, prototypes: protos };
}

export async function runBenchmark(o: BenchOptions): Promise<BenchmarkReport> {
  deterministicIds(true);
  try {
    const strategy = { ...DEFAULT_STRATEGY, ...(o.strategy ?? {}) };
    const arms = o.arms ?? ['single_prompt', 'multi_agent_cycle', 'evolutionary'];
    const ref = await freshStore(o, strategy);
    const mission = await loadSeed(ref, JSON.parse(JSON.stringify(o.seed)));

    const raw: ArmRaw[] = [];
    for (const a of arms) {
      o.log?.(`arm ${a}`);
      raw.push(a === 'single_prompt' ? await runSinglePrompt(o, mission) : await runEngineArm(o, a, strategy));
    }

    // One common ledger: seeds plus every verified or refuted claim any arm found.
    const common: Claim[] = [...(await ref.claims(mission.id)), ...raw.flatMap(r => r.claims)];
    // Conventional reference: what repeated one-shot prompting produces.
    const conventional = raw.find(r => r.arm === 'single_prompt')?.ideas ?? [];

    const scores: ArmScore[] = raw.map(r => {
      const others = raw.filter(x => x.arm !== r.arm).flatMap(x => x.ideas);
      const unique = r.ideas.filter(i => others.every(x => similarity(i.sig, x.sig) < NOVEL)).length;
      const conv = r.arm === 'single_prompt' ? r.ideas.length : r.ideas.filter(i => conventional.some(x => similarity(i.sig, x.sig) >= strategy.conventionalThreshold)).length;
      const feas = r.ideas.map(i => checkFeasibility({ required_capabilities: i.caps }, common, mission));
      const count = (s: string) => feas.filter(f => f.status === s).length;
      const verified = r.claims.filter(c => c.status === 'verified').length;
      const per10 = (n: number) => r.calls ? +((n * 10) / r.calls).toFixed(3) : 0;
      return {
        arm: r.arm, calls: r.calls, tokens: r.tokens, usd: +r.usd.toFixed(6), cycles: r.cycles,
        ideas: r.ideas.length, unique_vs_other_arms: unique, conventional: conv,
        feasible: count('feasible'), unverified: count('unverified'), blocked: count('blocked'),
        verified_claims_found: verified,
        mean_idea_evidence: feas.length ? +(feas.reduce((s, f) => s + f.evidence, 0) / feas.length).toFixed(3) : 0,
        prototypes_ran: r.prototypes.ran, prototypes_passed: r.prototypes.passed,
        per_10_calls: { unique: per10(unique), feasible: per10(count('feasible')), verified_claims: per10(verified) },
      };
    });

    const bestBy = (f: (a: ArmScore) => number): ArmKind | 'tie' => {
      const s = [...scores].sort((a, b) => f(b) - f(a));
      return s.length > 1 && f(s[0]) === f(s[1]) ? 'tie' : s[0].arm;
    };
    return {
      mission: mission.title, models: o.models.map(m => `${m.id} (${m.tier})`), budget_calls: o.budgetCalls, strategy, arms: scores,
      best: {
        novelty: bestBy(a => a.per_10_calls.unique),
        feasibility: bestBy(a => a.per_10_calls.feasible),
        evidence_quality: bestBy(a => a.mean_idea_evidence + a.per_10_calls.verified_claims),
        experimental_success: bestBy(a => a.prototypes_passed),
        cost: bestBy(a => -a.calls),
      },
      ideas: Object.fromEntries(raw.map(r => [r.arm, r.ideas.map(i => ({ title: i.title, status: checkFeasibility({ required_capabilities: i.caps }, common, mission).status }))])),
    };
  } finally { deterministicIds(false); }
}

export function reportMarkdown(r: BenchmarkReport, note: string): string {
  const rows = r.arms.map(a => `| ${a.arm} | ${a.calls} | ${a.cycles} | ${a.ideas} | ${a.unique_vs_other_arms} | ${a.conventional} | ${a.feasible} / ${a.unverified} / ${a.blocked} | ${a.verified_claims_found} | ${a.mean_idea_evidence} | ${a.prototypes_passed}/${a.prototypes_ran} | ${a.per_10_calls.unique} | ${a.per_10_calls.feasible} |`).join('\n');
  return `# Benchmark: ${r.mission}

Budget: ${r.budget_calls} model calls per arm · models: ${r.models.join(', ')}

> ${note}

| Arm | Calls | Cycles | Ideas | Unique vs other arms | Conventional | Feasible / unverified / blocked | Verified claims found | Mean idea evidence | Prototypes passed | Unique per 10 calls | Feasible per 10 calls |
|---|---|---|---|---|---|---|---|---|---|---|---|
${rows}

Best per dimension: ${Object.entries(r.best).map(([k, v]) => `${k}: **${v}**`).join(' · ')}

${Object.entries(r.ideas).map(([arm, list]) => `## ${arm}\n${list.map(i => `- ${i.title} (${i.status})`).join('\n') || '- none'}`).join('\n\n')}

## How to read this
- Every arm had the same call budget; engine arms may stop a little under it when a cycle ends.
- "Feasible" is decided by code against one common ledger of verified claims (from all arms plus the seeds), not by a model.
- "Unique" and "conventional" use token overlap; read the idea lists before drawing conclusions.
- Prototype passes come from running generated code in a sandbox against its own pre-registered threshold: a simulation result, not a real-world one.
`;
}
