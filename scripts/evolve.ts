import { createHash } from 'node:crypto';
import { PLATFORMS } from '../src/lab/platforms.js';
// Evolution runner (scheduled in GitHub Actions, so it runs with the owner's computer off).
// 1. Radar: new models on the connected Workers AI account, free models elsewhere, new open-source tools and
//    research-method papers. No model calls.
// 2. Model evaluation: new Workers AI text models are graded by code on the eval suite against the incumbent of
//    their tier; a strictly better free model is proposed and, if the autonomy policy allows, adopted (new release).
// 3. Self-assessment: one reasoning call reads metrics, failures, the radar and the roadmap and proposes at most
//    three improvements. The Worker classifies each one deterministically: low-risk ones proceed on their own
//    (method trials auto-revert; strategy candidates must win benchmarks first), the rest wait for the owner.
// The runner authenticates with a scoped token that cannot change autonomy levels, policy, budgets or approvals.
import { readFileSync } from 'node:fs';
import { parseJson } from '../src/agents/roles.js';
import { evaluateModel, candidateWins, type EvalResult } from '../src/evolution/evals.js';
import { EVOLUTION_CALLS_PER_RUN, PROTECTED } from '../src/evolution/policy.js';
import { workersAIRest } from '../src/models/provider.js';
import type { Tier } from '../src/models/router.js';
import { webTools } from '../src/tools/research.js';
import { modelSpecsFromEnv, workersAiList } from '../src/worker/config.js';

const base = process.env.ENGINE_URL, token = process.env.ENGINE_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID, cfToken = process.env.CLOUDFLARE_API_TOKEN;
if (!base || !token) { console.error('ENGINE_URL and ENGINE_TOKEN are required'); process.exit(1); }
const H: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
  // Behind Cloudflare Access, runners also present a short-lived Access service token created for this run.
  ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET ?? '' } : {}) };
const api = async (p: string, body?: unknown) => {
  const r = await fetch(`${base}${p}`, body ? { method: 'POST', headers: H, body: JSON.stringify(body) } : { headers: H });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${p} ${r.status} ${JSON.stringify(j).slice(0, 200)}`);
  return j;
};
const log = (...a: unknown[]) => console.log(...a);
const summary: Record<string, unknown> = { radar: 0, evaluated: [], adopted: [], proposals: [], calls: 0, errors: [] as string[] };
let calls = 0;
const budget = Number(process.env.EVOLUTION_CALLS ?? EVOLUTION_CALLS_PER_RUN);

const evo = await api('/api/evolution');
if (evo.emergency_stop === 'on') { log('Emergency stop is on: evolution does nothing.'); process.exit(0); }
const adopted = evo.config.models ?? [];
const current = workersAiList(process.env as any, adopted);

// ---------------------------------------------------------------- 1. radar
const radar: { key: string; title: string; detail: Record<string, unknown> }[] = [];
let catalogue: { name: string; description?: string; properties?: any[]; task?: any }[] = [];
if (account && cfToken) {
  try {
    const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/models/search?per_page=200&task=Text%20Generation`, { headers: { authorization: `Bearer ${cfToken}` } });
    const j: any = await r.json();
    if (!r.ok || j.success === false) throw new Error(`catalogue ${r.status} ${JSON.stringify(j.errors ?? '').slice(0, 200)}`);
    catalogue = j.result ?? [];
    for (const m of catalogue) radar.push({ key: `workers-ai:${m.name}`, title: `Workers AI model ${m.name}`, detail: { source: 'workers-ai catalogue', description: (m.description ?? '').slice(0, 400), free: true, connected: true } });
  } catch (e) { (summary.errors as string[]).push(`workers-ai catalogue: ${(e as Error).message}`); }
}
try {
  const r = await fetch('https://openrouter.ai/api/v1/models'); const j: any = await r.json();
  for (const m of (j.data ?? []).filter((m: any) => m.pricing?.prompt === '0' && m.pricing?.completion === '0').slice(0, 60)) {
    radar.push({ key: `openrouter:${m.id}`, title: `Free model ${m.id} (OpenRouter)`, detail: { source: 'openrouter', context: m.context_length, free: true, connected: false, needs: 'a free OpenRouter key (owner approval: new credential)' } });
  }
} catch (e) { (summary.errors as string[]).push(`openrouter: ${(e as Error).message}`); }

const tools = webTools({ allowlist: [], githubToken: process.env.GITHUB_TOKEN });
const since = new Date(Date.now() - 180 * 864e5).toISOString().slice(0, 10);
for (const q of ['autonomous research agent LLM', 'scientific hypothesis generation LLM', 'patent search API open source', 'evolutionary search LLM program', 'retrieval augmented scientific literature']) {
  try {
    for (const h of await tools.searchRepos(`${q} pushed:>${since} stars:>50`, 5)) radar.push({ key: h.url, title: `Repo ${h.title}`, detail: { source: 'github', query: q, summary: h.summary, ...(h.meta ?? {}) } });
  } catch (e) { (summary.errors as string[]).push(`github: ${(e as Error).message}`); }
}
for (const q of ['automated scientific discovery large language models', 'LLM agents research evaluation benchmark', 'hypothesis generation novelty evaluation']) {
  try {
    for (const h of await tools.searchPapers(q, 4)) radar.push({ key: h.url, title: `Paper: ${h.title}`, detail: { source: 'papers', query: q, summary: h.summary.slice(0, 500), ...(h.meta ?? {}) } });
  } catch (e) { (summary.errors as string[]).push(`papers: ${(e as Error).message}`); }
}
// Platform documentation watch: the lab's platform models cite these pages. A changed page, or a cited quote that is
// no longer on it, puts the platform model on the radar for review (its values stay as they are until reviewed).
for (const pl of Object.values(PLATFORMS)) for (const url of pl.docs) {
  try {
    const r = await fetch(url, { headers: { 'user-agent': 'invention-os-docwatch' } });
    if (!r.ok) { (summary.errors as string[]).push(`docs ${url}: ${r.status}`); continue; }
    const text = (await r.text()).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase();
    const hash = createHash('sha256').update(text).digest('hex').slice(0, 16);
    const cited = [...pl.rateLimits, ...pl.rules].filter(x => x.source === url && x.quote);
    const missing = cited.filter(x => !text.includes(x.quote!.toLowerCase().replace(/\s+/g, ' '))).map(x => x.quote);
    radar.push({ key: `docs:${url}#${hash}`, title: `${missing.length ? 'Review' : 'Docs snapshot'}: ${pl.name} ${url}`, detail: { source: 'platform-docs', platform: pl.id, url, hash, quotes_checked: cited.length, quotes_missing: missing, action: missing.length ? 'platform model needs review: a cited quote is no longer on the page' : 'snapshot; a new hash later means the page changed' } });
  } catch (e) { (summary.errors as string[]).push(`docs ${url}: ${(e as Error).message}`); }
}
summary.radar = (await api('/api/evolution/radar', { items: radar })).added;
log(`radar: ${radar.length} findings, ${summary.radar} new`);

// ---------------------------------------------------------------- 2. model evaluation
const tierOf = (name: string): Tier | null => {
  const n = name.toLowerCase();
  if (/(qwq|r1|reason|think|o\d-)/.test(n)) return 'reasoning';
  const b = Number(/(\d+(?:\.\d+)?)b\b/.exec(n)?.[1] ?? NaN);
  if (!Number.isFinite(b)) return null;
  return b >= 60 ? 'large' : b >= 20 ? 'medium' : b >= 7 ? 'small' : null;
};
if (account && cfToken && catalogue.length) {
  const known = new Set([...current.map(m => m.model), ...(evo.evals ?? []).map((e: any) => e.key)]);
  const fresh = catalogue.filter(m => !known.has(m.name) && /instruct|chat|qwq|r1|reason|-it\b/i.test(m.name) && tierOf(m.name)).slice(0, 2);
  const incumbentCache = new Map<string, EvalResult>();
  for (const m of fresh) {
    if (calls + 10 > budget) break;
    const tier = tierOf(m.name)!;
    const inc = current.find(x => x.tier === tier);
    const provider = (model: string) => workersAIRest({ accountId: account, apiToken: cfToken, model });
    const cand = await evaluateModel(provider(m.name)); calls += 5;
    let incRes = inc ? incumbentCache.get(inc.model) : undefined;
    if (inc && !incRes) { incRes = await evaluateModel(provider(inc.model)); calls += 5; incumbentCache.set(inc.model, incRes); }
    await api('/api/evolution/evals', { key: m.name, title: `${m.name} (${tier})`, detail: { tier, candidate: cand, incumbent: incRes ?? null }, score: cand.score });
    if (inc && incRes) await api('/api/evolution/evals', { key: inc.model, title: `${inc.model} (${tier}, current)`, detail: { tier, candidate: incRes }, score: incRes.score });
    (summary.evaluated as any[]).push({ model: m.name, tier, score: cand.score, incumbent: inc?.model, incumbent_score: incRes?.score });
    log(`eval ${m.name}: ${cand.passed}/${cand.total} vs ${inc?.model ?? 'none'} ${incRes?.passed ?? '-'}/${incRes?.total ?? '-'}`);
    if (!incRes || candidateWins(cand, incRes)) {
      const prop = await api('/api/evolution/proposals', { kind: 'model_adopt', title: `Use ${m.name} for the ${tier} tier`, rationale: `passed ${cand.passed}/${cand.total} graded tasks vs ${incRes ? `${incRes.passed}/${incRes.total} for ${inc!.model}` : 'no current model in this tier'}`, change: { provider: 'workers-ai', model: m.name, tier, replaces: inc?.id ?? null }, metric: 'eval tasks passed', priority: 0.8 });
      if (prop.outcome === 'open') {
        const rel = await api(`/api/evolution/proposals/${prop.item.id}/adopt`, { evidence: { candidate: cand, incumbent: incRes ?? null } }).catch(e => ({ error: String(e) }));
        (summary.adopted as any[]).push({ model: m.name, release: rel.version ?? rel.error });
      } else (summary.proposals as any[]).push({ title: prop.item.title, outcome: prop.outcome });
    }
  }
}

// ---------------------------------------------------------------- 3. self-assessment and proposals
if (calls < budget) {
  // Only models still in the live catalogue (Cloudflare retires models; a retired one would fail every call).
  const live = new Set(catalogue.map(c => c.name));
  const models = modelSpecsFromEnv(process.env as any, adopted).filter(m => !catalogue.length || m.provider.name !== 'workers-ai' || live.has(m.provider.model));
  const reasoner = (models.find(m => m.tier === 'reasoning') ?? models[0])?.provider;
  if (reasoner) {
    const state = await api('/api/state').catch(() => ({}));
    const intelligence = (() => { try { return readFileSync('docs/INTELLIGENCE.md', 'utf8').split('\n').filter(l => /\| (Not yet|Next|Partial|Planned)/.test(l)).join('\n').slice(0, 4000); } catch { return ''; } })();
    const decisions = (state.decisions ?? []).slice(0, 80).map((d: any) => `${d.agent}: ${d.action}`);
    const failures = Object.entries(decisions.reduce((a: Record<string, number>, d: string) => { if (/fallback|failed|not found|unavailable|deferred|exhausted/.test(d)) a[d] = (a[d] ?? 0) + 1; return a; }, {}));
    const r = await reasoner.chat({
      system: `You are the evolution planner of Invention OS, an autonomous scientific research and invention engine. You improve its research accuracy, reasoning and invention quality, reliability, security and cost. You never turn it into a general-purpose assistant, never add features for their own sake, and never propose changes to: ${PROTECTED.join('; ')}. Reply with JSON only.`,
      user: `Propose at most 3 improvements with the highest measurable value. Prefer removing a weakness over adding a feature.
Kinds: "method" (one instruction sentence for one agent role; change {"role","content"}), "strategy" (change {"params": {one or two strategy parameters}}), "feature" (new code; change {"summary","files"}), "architecture", "permission" (new credential or source), "spend".
Each needs a metric that would show it worked, and a priority 0-1.
Return {"proposals":[{"kind","title","rationale","metric","priority","change"}]}.

METRICS: ${JSON.stringify(state.metrics ?? {})}
RECENT FAILURES: ${JSON.stringify(failures)}
NOT YET BUILT OR PARTIAL: ${intelligence}
CURRENT ROADMAP: ${JSON.stringify((evo.roadmap ?? []).map((x: any) => ({ title: x.title, status: x.status, kind: x.change_kind })))}
NEW ON THE RADAR: ${JSON.stringify(radar.slice(0, 25).map(x => x.title))}
ACTIVE STRATEGY: ${JSON.stringify(state.strategy?.params ?? {})}`,
      maxTokens: 2500, temperature: 0.4,
    });
    calls++;
    let props: any[] = [];
    try { props = parseJson<{ proposals: any[] }>(r.text).proposals ?? []; } catch (e) { (summary.errors as string[]).push(`planner reply: ${(e as Error).message}`); }
    for (const p of props.slice(0, 3)) {
      if (!p?.kind || !p?.title) continue;
      const res = await api('/api/evolution/proposals', p).catch(e => ({ outcome: `error ${e}` }));
      (summary.proposals as any[]).push({ title: p.title, kind: p.kind, outcome: res.outcome, risk: res.item?.risk });
      if (res.outcome !== 'open') continue;
      if (p.kind === 'method') {
        const rel = await api(`/api/evolution/proposals/${res.item.id}/adopt`, { evidence: { note: 'trial: adopted or reverted on outcome metrics after 3 cycles' } }).catch(e => ({ error: String(e) }));
        (summary.adopted as any[]).push({ method: p.title, release: rel.version ?? rel.error });
      } else if (p.kind === 'strategy') {
        // Strategies are never adopted on a proposal alone: they become candidates and must win benchmarks.
        await api('/api/strategies', { name: p.title, params: p.change?.params ?? {}, rationale: p.rationale });
      }
    }
  }
}

summary.calls = calls;
await api('/api/evolution/run', summary);
log(JSON.stringify(summary, null, 2));
