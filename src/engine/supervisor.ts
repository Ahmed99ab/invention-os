// Supervisor: the only path to a model. Picks a model per role from the pool, falls back on failure,
// enforces budget and call caps, records every call's cost, and remembers which model served which role
// in this cycle so critics can be kept on a different model from authors.
import { isExternal, redact } from '../security/redact.js';
import type { ChatRequest, ChatResponse, ModelProvider } from '../models/provider.js';
import { INDEPENDENT_FROM, ModelPool, ResourcesExhausted, type ModelSpec } from '../models/router.js';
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

  async call(role: Role, mission: Mission, req: ChatRequest): Promise<ChatResponse> {
    const { budget } = mission.policy;
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const day = await this.store.spent(dayStart.toISOString(), mission.id);
    const cyc = await this.store.spent('1970-01-01', mission.id, mission.cycle);
    if (cyc.calls >= budget.maxModelCallsPerCycle) throw new BudgetExceeded(`cycle call cap ${budget.maxModelCallsPerCycle} reached`);
    if (budget.usdPerDay > 0 && day.usd >= budget.usdPerDay) throw new BudgetExceeded(`daily budget ${budget.usdPerDay} USD reached`);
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

    const cands = await this.candidates(role);
    const errors: string[] = [];
    let refusedPaid = 0;
    for (const m of cands) {
      const p = m.provider;
      if ((p.price[0] > 0 || p.price[1] > 0) && (budget.usdPerDay <= 0 || global.usdPerDay <= 0)) { refusedPaid++; errors.push(`${m.id}: paid model, budget 0`); continue; }
      const external = isExternal(p.name);
      if (external && mission.policy.confidential !== false) { errors.push(`${m.id}: confidential mission, external provider not used`); continue; }
      try {
        const res = await p.chat(external ? { ...req, system: redact(req.system), user: redact(req.user) } : req);
        this.lastModel.set(role, m.id);
        await this.store.addCost({
          mission_id: mission.id, cycle: mission.cycle, role, provider: res.provider, model: res.model,
          tokens_in: res.tokensIn, tokens_out: res.tokensOut, usd: res.usd,
        });
        return res;
      } catch (e) {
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
