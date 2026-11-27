// Internal research loop: improves the engine's own research strategy.
// 1. If no candidate strategy is waiting, a reasoning model proposes ONE parameter change from the engine's metrics.
// 2. Active and candidate strategies each run the evolutionary arm at the same call budget (independent fresh memories).
// 3. The result is posted to the engine. Two independent wins create an approval request; the owner decides.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseJson } from '../src/agents/roles.js';
import { runBenchmark, type ArmScore } from '../src/bench/benchmark.js';
import { STRATEGY_BOUNDS } from '../src/engine/strategy.js';
import { runPrototype } from '../src/runner/prototype.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { webTools } from '../src/tools/research.js';
import { modelSpecsFromEnv } from '../src/worker/config.js';

const base = process.env.ENGINE_URL, token = process.env.ENGINE_TOKEN;
if (!base || !token) { console.error('ENGINE_URL and ENGINE_TOKEN are required'); process.exit(1); }
const H: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
  // Behind Cloudflare Access, runners also present a short-lived Access service token created for this run.
  ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET ?? '' } : {}) };
const api = async (p: string, body?: unknown) => {
  const r = await fetch(`${base}${p}`, body ? { method: 'POST', headers: H, body: JSON.stringify(body) } : { headers: H });
  if (!r.ok) throw new Error(`${p} ${r.status}`); return r.json() as Promise<any>;
};
const budget = Number(process.env.BUDGET_CALLS ?? 30);
const models = modelSpecsFromEnv(process.env as any);
if (!models.length) { console.error('no models'); process.exit(1); }

const { active, all } = await api('/api/strategies');
let candidate = all.find((s: any) => s.status === 'candidate' && s.benchmarks.length < 3);
if (!candidate) {
  const state = await api('/api/state');
  const reasoner = (models.find(m => m.tier === 'reasoning') ?? models[0]).provider;
  const r = await reasoner.chat({
    system: 'You improve an autonomous research engine. Propose exactly one change to its strategy parameters that should raise verified discoveries per model call. Reply with JSON only.',
    user: `Current parameters: ${JSON.stringify(active.params)}
Allowed bounds: ${JSON.stringify(STRATEGY_BOUNDS)}
Metrics: ${JSON.stringify(state.metrics ?? {})}
Recent decisions: ${JSON.stringify((state.decisions ?? []).slice(0, 30).map((d: any) => `${d.agent}: ${d.action} - ${d.rationale}`))}
Strategies already tried: ${JSON.stringify(all.map((s: any) => ({ v: s.version, status: s.status, params: s.params, rationale: s.rationale })))}
Return {"name": string, "params": {<one or two keys>: number}, "rationale": string}`,
    maxTokens: 1500,
  });
  const p = parseJson<{ name: string; params: Record<string, number>; rationale: string }>(r.text);
  candidate = await api('/api/strategies', p);
  console.log('proposed', candidate.name, candidate.params, p.rationale);
}

const seed = JSON.parse(readFileSync('missions/telegram-acquisition.json', 'utf8'));
const tools = (webTools({ allowlist: seed.mission.policy.fetchAllowlist, githubToken: process.env.GITHUB_TOKEN, patentsViewKey: process.env.PATENTSVIEW_API_KEY }));
const run = async (params: any) => (await runBenchmark({
  newDb: () => nodeSqlite(), schema: readFileSync('schema.sql', 'utf8'), seed, models, tools, budgetCalls: budget,
  strategy: params, arms: ['evolutionary'], runPrototype: c => runPrototype(c, 60_000), log: console.log,
})).arms[0];
const score = (a: ArmScore) => a.per_10_calls.verified_claims + a.per_10_calls.feasible + a.prototypes_passed + 0.5 * a.per_10_calls.unique;
const A = await run(active.params), B = await run(candidate.params);
const wins = score(B) > score(A) * 1.1;
const summary = `active ${score(A).toFixed(2)} vs candidate ${score(B).toFixed(2)} (verified/10 calls ${A.per_10_calls.verified_claims} vs ${B.per_10_calls.verified_claims}, feasible/10 ${A.per_10_calls.feasible} vs ${B.per_10_calls.feasible}, prototypes passed ${A.prototypes_passed} vs ${B.prototypes_passed}, calls ${A.calls} vs ${B.calls})`;
console.log(wins ? 'CANDIDATE WINS' : 'candidate does not win', summary);
await api(`/api/strategies/${candidate.id}/benchmark`, { wins, summary, run_url: process.env.RUN_URL ?? null });
mkdirSync('runs', { recursive: true });
writeFileSync(`runs/internal-${Date.now()}.json`, JSON.stringify({ active, candidate, A, B, wins, summary }, null, 2));
