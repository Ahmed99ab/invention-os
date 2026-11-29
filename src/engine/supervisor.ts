// Supervisor: the only path to a model. Picks a model per role from the pool, falls back on failure,
// enforces budget and call caps, records every call's cost, and remembers which model served which role
// in this cycle so critics can be kept on a different model from authors.
import { isExternal, redact } from '../security/redact.js';
import { mayReceive, type DataClass } from '../security/ai-policy.js';
import { FREE_PROVIDERS } from '../models/free.js';
import type { ChatRequest, ChatResponse, ModelProvider } from '../models/provider.js';
import { INDEPENDENT_FROM, ModelPool, ResourcesExhausted, ROLE_TIERS, type ModelSpec } from '../models/router.js';
import type { Store } from '../store/store.js';
import type { Mission } from '../types.js';

export class BudgetExceeded extends Error {}

export type Role =
  | 'chief_scientist' | 'explorer' | 'protocol_researcher' | 'inventor' | 'cross_domain'
  | 'engineer' | 'experimenter' | 'devils_advocate' | 'economist' | 'memory' | 'evolution' | 'supervisor';

type ProviderMap = Partial<Record<Role | 'default', ModelProvider>>;

export class Supervisor {
  readonly pool: ModelPool;
  private lastModel = new Map<Role, string>();
  /** How long a call may wait for a per-minute rate limit to clear instead of parking the whole stage (0: never).
   *  Production sets 65 s: a free tier's per-minute limit clears in about a minute, and parking a research stage
   *  for a tick throws away the hops it had done (2026-11-28: the delivery-route mission repeated the same two hops
   *  every 15 minutes for an hour). Daily limits are never waited for. */
  shortWaitMs = 0;

  constructor(private store: Store, models: ProviderMap | ModelPool) {
    if (models instanceof ModelPool) { this.pool = models; return; }
    // Legacy/simple form: one provider per role (or a default). Each becomes its own model in the pool.
    const specs: ModelSpec[] = [];
    const seen = new Map<ModelProvider, string>();
    for (const [k, p] of Object.entries(models)) {
      if (!p || seen.has(p)) continue;
      const id = `${k}:${p.name}/${p.model}`; seen.set(p, id);
      specs.push({ id, family: p.name, tier: 'large', provider: p });
    }
    this.pool = new ModelPool(specs, store);
    this.fixed = { map: models, ids: seen };
  }
  private fixed: { map: ProviderMap; ids: Map<ModelProvider, string> } | null = null;

  /** Prompt addenda adopted (or on trial) through the self-improvement loop. */
  addenda(missionId: string, role: Role) { return this.store.activeAddenda(missionId, role); }

  private async candidates(role: Role): Promise<ModelSpec[]> {
    if (this.fixed) {
      const p = this.fixed.map[role] ?? this.fixed.map.default;
      if (!p) throw new Error(`no model provider configured for role ${role}`);
      const spec = this.pool.models.find(m => m.id === this.fixed!.ids.get(p))!;
      return (await this.pool.coolingUntil(spec)) ? [] : [spec];
    }
    const dep = INDEPENDENT_FROM[role];
    return this.pool.candidates(role, dep ? this.lastModel.get(dep) : undefined);
  }

  /** Today's use of a provider family: calls, and for Workers AI an estimate of the daily neurons. */
  private async usage(family: string, since: string) {
    const rows = await this.store.db.all<{ model: string; tin: number; tout: number; n: number }>('SELECT model, SUM(tokens_in) tin, SUM(tokens_out) tout, COUNT(*) n FROM costs WHERE provider=? AND created_at>=? GROUP BY model', [family, since]);
    let neurons = 0, calls = 0;
    for (const r of rows) { const f = neuronRate(r.model); neurons += ((r.tin ?? 0) * f[0] + (r.tout ?? 0) * f[1]) / 1e6; calls += r.n; }
    return { calls, neurons: Math.round(neurons) };
  }

  /** Free allowance left for this call. Ordinary work stops short of each family's daily limit so the last part
   *  is always kept for self-healing and other critical calls (RESERVE). */
  private async allowance(family: string, critical: boolean, since: string): Promise<string | null> {
    const share = critical ? 1 : 1 - RESERVE;
    const fp = FREE_PROVIDERS.find(p => p.id === family);
    if (fp) { const u = await this.usage(family, since); return u.calls >= fp.dailyRequests * share ? `${family}: ${u.calls} of ${fp.dailyRequests} free requests used today${critical ? '' : ' (the rest is kept for critical work)'}` : null; }
    if (family === 'workers-ai') { const u = await this.usage(family, since); return u.neurons >= WORKERS_AI_NEURONS * share ? `workers-ai: about ${u.neurons} of ${WORKERS_AI_NEURONS} free neurons used today${critical ? '' : ' (the rest is kept for critical work)'}` : null; }
    return null;
  }

  async call(role: Role, mission: Mission, req: ChatRequest, opts: { dataClass?: DataClass; critical?: boolean; kernel?: boolean } = {}): Promise<ChatResponse> {
    try { return await this.callOnce(role, mission, req, opts); }
    catch (e) {
      if (!(e instanceof ResourcesExhausted) || !this.shortWaitMs) throw e;
      const wait = Date.parse(e.until) - Date.now();
      if (!(wait > 0 && wait <= this.shortWaitMs)) throw e;
      await this.store.decide(mission.id, mission.cycle, 'supervisor', `waited for a rate limit (${role})`, `${Math.ceil(wait / 1000)} s until ${e.until}, then one more try`);
      await new Promise(r => setTimeout(r, wait + 500));
      return this.callOnce(role, mission, req, opts);
    }
  }

  private async callOnce(role: Role, mission: Mission, req: ChatRequest, opts: { dataClass?: DataClass; critical?: boolean; kernel?: boolean } = {}): Promise<ChatResponse> {
    const { budget } = mission.policy;
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const day = await this.store.spent(dayStart.toISOString(), mission.id);
    const cyc = await this.store.spent('1970-01-01', mission.id, mission.cycle);
    // Kernel work is not a mission's research: it has its own daily cap (LIMITS.kernelCallsPerDay) and the global caps,
    // and it must not use up a mission's cycle allowance (2026-11-29: the kernel was refused with "cycle call cap 45").
    if (!opts.kernel && cyc.calls >= budget.maxModelCallsPerCycle) throw new BudgetExceeded(`cycle call cap ${budget.maxModelCallsPerCycle} reached`);
    if (!opts.kernel && budget.usdPerDay > 0 && day.usd >= budget.usdPerDay) throw new BudgetExceeded(`daily budget ${budget.usdPerDay} USD reached`);
    if (budget.usdPerCycle > 0 && cyc.usd >= budget.usdPerCycle) throw new BudgetExceeded(`cycle budget ${budget.usdPerCycle} USD reached`);
    // Project caps (shared by all the project's missions) and the global cap (all projects together).
    if (mission.project_id) {
      const p = await this.store.project(mission.project_id);
      if (p?.status === 'archived') throw new BudgetExceeded(`project ${p.name} is archived`);
      const ps = await this.store.spentProject(mission.project_id, dayStart.toISOString());
      if (p?.budget.maxModelCallsPerDay && ps.calls >= p.budget.maxModelCallsPerDay) throw new BudgetExceeded(`project ${p.name}: daily call cap ${p.budget.maxModelCallsPerDay} reached`);
      if (p?.budget.usdPerDay && p.budget.usdPerDay > 0 && ps.usd >= p.budget.usdPerDay) throw new BudgetExceeded(`project ${p.name}: daily budget ${p.budget.usdPerDay} USD reached`);
    }
    const global = await globalBudget(this.store);
    const all = await this.store.spent(dayStart.toISOString());
    if (all.calls >= global.maxModelCallsPerDay) throw new BudgetExceeded(`global daily call cap ${global.maxModelCallsPerDay} reached`);
    if (global.usdPerDay > 0 && all.usd >= global.usdPerDay) throw new BudgetExceeded(`global daily budget ${global.usdPerDay} USD reached`);

    // What the prompt contains decides which providers may see it (owner's policy, src/security/ai-policy.ts).
    const cls: DataClass = opts.dataClass ?? (mission.policy.confidential === false ? 'public' : 'research');
    const critical = !!opts.critical;
    let cands = await this.candidates(role);
    // Ordinary work goes to approved free external providers first, keeping Workers AI for critical work.
    if (!critical && !this.fixed) cands = [...cands].sort((a, b) => ROLE_RANK(role, a) - ROLE_RANK(role, b) || (a.family === 'workers-ai' ? 1 : 0) - (b.family === 'workers-ai' ? 1 : 0));
    const errors: string[] = [];
    let refusedPaid = 0;
    for (const m of cands) {
      const p = m.provider;
      if ((p.price[0] > 0 || p.price[1] > 0) && (budget.usdPerDay <= 0 || global.usdPerDay <= 0)) { refusedPaid++; errors.push(`${m.id}: paid model, budget 0`); continue; }
      const external = isExternal(p.name);
      if (external && !mayReceive(m.family, cls)) { errors.push(`${m.id}: confidential ${cls} data, provider not approved for it`); continue; }
      const full = await this.allowance(m.family, critical, dayStart.toISOString());
      if (full) { errors.push(full); continue; }
      // Request-size limits learned from earlier refusals (free tiers cap tokens per request or per minute).
      const need = Math.ceil((req.system.length + req.user.length) / 3.5) + (req.maxTokens ?? 1500);
      const limit = Number(await this.store.getSystem(`limit:${m.id}`));
      let sent = req;
      if (limit && need > limit) {
        // Fit the request to the learned limit instead of stalling (2026-11-28: a research step needed about 8,430
        // tokens against Groq's 8,000 and the mission sat parked). First a smaller reply budget (never under 800
        // tokens), then the tail of the material is cut, by at most 40%; beyond that the model is skipped.
        const over = need - limit + 200, out = req.maxTokens ?? 1500, cutOut = Math.min(over, Math.max(0, out - 800));
        const cutChars = Math.ceil((over - cutOut) * 3.5);
        if (cutChars > req.user.length * 0.4) { errors.push(`${m.id}: request too large (about ${need} tokens, limit ${limit})`); continue; }
        sent = { ...req, maxTokens: out - cutOut, user: cutChars > 0 ? `${req.user.slice(0, req.user.length - cutChars)}\n[material shortened to fit this model's request limit]` : req.user };
        await this.store.decide(mission.id, mission.cycle, 'supervisor', `request fitted (${role})`, `${m.id}: about ${need} tokens against a limit of ${limit}; reply budget ${out}→${out - cutOut}, material cut by ${cutChars} characters`);
      }
      try {
        const res = await p.chat(external ? { ...sent, system: redact(sent.system), user: redact(sent.user) } : sent);
        this.lastModel.set(role, m.id);
        await this.store.addCost({
          mission_id: opts.kernel ? null as any : mission.id, cycle: mission.cycle, role, provider: res.provider, model: res.model,
          tokens_in: res.tokensIn, tokens_out: res.tokensOut, usd: res.usd,
        });
        return res;
      } catch (e) {
        const lim = /request too large|\b413\b/i.test((e as Error).message) ? Number(/Limit\s*:?\s*(\d{3,})/i.exec((e as Error).message)?.[1]) : NaN;
        if (Number.isFinite(lim)) await this.store.setSystem(`limit:${m.id}`, String(lim));
        const c = await this.pool.fail(m, e);
        errors.push(`${m.id}: ${c.reason} (${(e as Error).message.slice(0, 120)})`);
        await this.store.decide(mission.id, mission.cycle, 'supervisor', `model fallback (${role})`, `${m.id} ${c.reason}, cooling until ${c.until}`);
      }
    }
    if (cands.length && refusedPaid === cands.length) throw new BudgetExceeded(`only paid models available for ${role} and mission budget is 0 USD/day: ${errors.join('; ')}`);
    throw new ResourcesExhausted(`no model available for ${role}: ${errors.join('; ') || 'all cooling down'}`, await this.pool.earliestRelease());
  }
}

/** Owner-set limits across all projects. Paid models stay off while usdPerDay is 0 (the default). */
export async function globalBudget(store: Store): Promise<{ usdPerDay: number; maxModelCallsPerDay: number }> {
  const raw = await store.getSystem('global_budget');
  return { usdPerDay: 0, maxModelCallsPerDay: 1500, ...(raw ? JSON.parse(raw) : {}) };
}

/** Share of each free daily allowance kept for critical work (kernel repairs, self-healing). */
export const RESERVE = 0.2;
/** Workers AI free allocation per day, in neurons. */
export const WORKERS_AI_NEURONS = 10_000;
/** Neurons per million tokens [in, out] (Cloudflare's published rates; unknown models count as the large rate). */
export function neuronRate(model: string): [number, number] {
  if (/8b|3b|1b/.test(model)) return [4119, 34868];
  if (/mistral-small|24b/.test(model)) return [31876, 50488];
  return [26668, 204805];
}
const ROLE_RANK = (role: Role, m: ModelSpec) => { const t = ROLE_TIERS[role].indexOf(m.tier); return t < 0 ? 9 : t; };
