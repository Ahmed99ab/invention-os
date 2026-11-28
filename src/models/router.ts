// Model pool: several models, each with a tier and a family (shared quota). Each role gets an ordered
// list of candidates by the tiers it needs; failures put a model (or its whole family) on cooldown,
// persisted in the database so every Worker invocation sees it. When nothing is available the caller
// gets ResourcesExhausted with the earliest time something frees up, and the engine parks the work.
import type { Role } from '../engine/supervisor.js';
import type { ModelProvider } from './provider.js';

export type Tier = 'reasoning' | 'large' | 'medium' | 'small';

export interface ModelSpec {
  id: string;
  family: string;            // models sharing one quota (e.g. all Workers AI models share the daily allocation)
  tier: Tier;
  provider: ModelProvider;
}

export interface CooldownStore {
  getSystem(key: string): Promise<string | null>;
  setSystem(key: string, value: string): Promise<void>;
}

export class ResourcesExhausted extends Error {
  constructor(message: string, readonly until: string) { super(message); }
}

/** Which tiers each role prefers, best first. Critique and judgement get reasoning models; extraction gets fast ones. */
export const ROLE_TIERS: Record<Role, Tier[]> = {
  chief_scientist: ['reasoning', 'large', 'medium', 'small'],
  devils_advocate: ['reasoning', 'large', 'medium', 'small'],
  supervisor: ['reasoning', 'large', 'medium', 'small'],
  inventor: ['large', 'reasoning', 'medium', 'small'],
  cross_domain: ['large', 'reasoning', 'medium', 'small'],
  evolution: ['large', 'reasoning', 'medium', 'small'],
  engineer: ['large', 'medium', 'reasoning', 'small'],
  experimenter: ['large', 'medium', 'reasoning', 'small'],
  protocol_researcher: ['medium', 'large', 'small', 'reasoning'],
  explorer: ['medium', 'large', 'small', 'reasoning'],
  economist: ['medium', 'large', 'small', 'reasoning'],
  memory: ['medium', 'small', 'large', 'reasoning'],
};

/** Roles whose model should differ from another role's, so critics don't share the author's blind spots. */
export const INDEPENDENT_FROM: Partial<Record<Role, Role>> = { devils_advocate: 'inventor', chief_scientist: 'cross_domain' };

export function classifyError(err: unknown): { scope: 'model' | 'family'; ms: number; reason: string } {
  const msg = String((err as Error)?.message ?? err).toLowerCase();
  const nextUtcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime() - Date.now(); };
  if (/daily|neuron|allocation|quota|exceeded your|insufficient|credit|3036/.test(msg)) return { scope: 'family', ms: nextUtcMidnight(), reason: 'quota exhausted' };
  // Too big for this model's (free-tier) request limit: not a fault of the model; the caller sends it elsewhere or smaller.
  if (/\b413\b|request too large|context.?length|maximum context|too many tokens/.test(msg)) return { scope: 'model', ms: 0, reason: 'request too large for this model' };
  if (/429|rate.?limit|too many requests/.test(msg)) return { scope: 'family', ms: 60_000, reason: 'rate limited' };
  if (/410|deprecated|retired|5028/.test(msg)) return { scope: 'model', ms: 30 * 24 * 3600_000, reason: 'model retired' };
  if (/404|not found|no such model|unknown model|invalid model|5007/.test(msg)) return { scope: 'model', ms: 24 * 3600_000, reason: 'model unavailable' };
  if (/401|403|unauthori|forbidden|api key/.test(msg)) return { scope: 'family', ms: 24 * 3600_000, reason: 'credentials rejected' };
  return { scope: 'model', ms: 5 * 60_000, reason: 'error' };
}

export class ModelPool {
  constructor(readonly models: ModelSpec[], private store: CooldownStore) {}

  private key(kind: 'model' | 'family', id: string) { return `cooldown:${kind}:${id}`; }

  async coolingUntil(m: ModelSpec): Promise<string | null> {
    const now = new Date().toISOString();
    for (const k of [this.key('model', m.id), this.key('family', m.family)]) {
      const v = await this.store.getSystem(k);
      if (v && v > now) return v;
    }
    return null;
  }

  /** Ordered candidates for a role. `avoid` is a model id to push to the back (independence). */
  async candidates(role: Role, avoid?: string): Promise<ModelSpec[]> {
    const tiers = ROLE_TIERS[role];
    const ranked = [...this.models].sort((a, b) => {
      const ta = tiers.indexOf(a.tier), tb = tiers.indexOf(b.tier);
      if (ta !== tb) return ta - tb;
      return (a.id === avoid ? 1 : 0) - (b.id === avoid ? 1 : 0);
    });
    if (avoid) {
      // Prefer any non-avoided model within the role's top two tiers before the avoided one.
      const top = new Set(tiers.slice(0, 2));
      const alt = ranked.filter(m => top.has(m.tier) && m.id !== avoid);
      const rest = ranked.filter(m => !alt.includes(m));
      ranked.splice(0, ranked.length, ...alt, ...rest);
    }
    const out: ModelSpec[] = [];
    for (const m of ranked) if (!(await this.coolingUntil(m))) out.push(m);
    return out;
  }

  async earliestRelease(): Promise<string> {
    let min: string | null = null;
    for (const m of this.models) { const u = await this.coolingUntil(m); if (u && (!min || u < min)) min = u; }
    return min ?? new Date(Date.now() + 60_000).toISOString();
  }

  async fail(m: ModelSpec, err: unknown) {
    const c = classifyError(err);
    const until = new Date(Date.now() + c.ms).toISOString();
    await this.store.setSystem(this.key(c.scope, c.scope === 'family' ? m.family : m.id), until);
    return { ...c, until };
  }
}
