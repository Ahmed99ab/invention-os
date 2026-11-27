// Supervisor: the only path to a model. Enforces budget, call caps and role->model routing,
// and records every call's cost. Paid providers are refused while the mission budget is 0.
import type { ChatRequest, ChatResponse, ModelProvider } from '../models/provider.js';
import type { Store } from '../store/store.js';
import type { Mission } from '../types.js';

export class BudgetExceeded extends Error {}

export type Role =
  | 'chief_scientist' | 'explorer' | 'protocol_researcher' | 'inventor' | 'cross_domain'
  | 'engineer' | 'experimenter' | 'devils_advocate' | 'economist' | 'memory' | 'evolution' | 'supervisor';

export class Supervisor {
  constructor(
    private store: Store,
    private providers: Partial<Record<Role | 'default', ModelProvider>>,
  ) {}

  /** Prompt addenda adopted (or on trial) through the self-improvement loop. */
  addenda(missionId: string, role: Role) { return this.store.activeAddenda(missionId, role); }

  provider(role: Role): ModelProvider {
    const p = this.providers[role] ?? this.providers.default;
    if (!p) throw new Error(`no model provider configured for role ${role}`);
    return p;
  }

  async call(role: Role, mission: Mission, req: ChatRequest): Promise<ChatResponse> {
    const p = this.provider(role);
    const { budget } = mission.policy;
    if ((p.price[0] > 0 || p.price[1] > 0) && budget.usdPerDay <= 0) {
      throw new BudgetExceeded(`${p.name}/${p.model} is a paid model and mission budget is 0 USD/day`);
    }
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const day = await this.store.spent(dayStart.toISOString(), mission.id);
    const cyc = await this.store.spent('1970-01-01', mission.id, mission.cycle);
    if (cyc.calls >= budget.maxModelCallsPerCycle) throw new BudgetExceeded(`cycle call cap ${budget.maxModelCallsPerCycle} reached`);
    if (day.usd >= budget.usdPerDay && budget.usdPerDay > 0) throw new BudgetExceeded(`daily budget ${budget.usdPerDay} USD reached`);
    if (cyc.usd >= budget.usdPerCycle && budget.usdPerCycle > 0) throw new BudgetExceeded(`cycle budget ${budget.usdPerCycle} USD reached`);

    const res = await p.chat(req);
    await this.store.addCost({
      mission_id: mission.id, cycle: mission.cycle, role, provider: res.provider, model: res.model,
      tokens_in: res.tokensIn, tokens_out: res.tokensOut, usd: res.usd,
    });
    return res;
  }
}
