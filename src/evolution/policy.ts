// Evolution policy: which self-changes the engine may make on its own, and which need the owner.
// This file is part of the protected core. The evolution engine has no API that can modify it, the
// mission policy, authentication, budgets or the honesty rules; it can only write the three runtime
// surfaces listed in AUTONOMOUS_SURFACES, each bounded and reversible.
import { STRATEGY_BOUNDS } from '../engine/strategy.js';
import type { Tier } from '../models/router.js';

export type ChangeKind =
  | 'model_adopt'      // route a role tier to a different free model on an already-connected provider
  | 'strategy'         // research-algorithm parameters inside STRATEGY_BOUNDS
  | 'method'           // one instruction sentence added to an agent role, trialled with automatic revert
  | 'feature'          // new capability that needs code
  | 'architecture'     // structural change to the system
  | 'permission'       // new credential, connector, domain or account access
  | 'spend';           // anything that can cost money

export type Risk = 'low' | 'high';

export const AUTONOMOUS_SURFACES = ['model routing (free models only)', 'strategy parameters (within fixed bounds)', 'agent method addenda (trial, auto-revert)'] as const;
export const PROTECTED = ['mission policy (forbidden and paid capabilities)', 'budgets and spending limits', 'approval gates', 'honesty and evidence rules (verbatim quote check)', 'authentication and secrets', 'fetch allowlists', 'this evolution policy', 'the mission specialisation (scientific research and invention)', 'lab safety rules (virtual only, compliance checks, simulations are never evidence)'] as const;

/** Words that signal an attempt to reach protected surfaces or drift into a generic assistant. */
const PROTECTED_TERMS = /\b(polic(y|ies)|forbidden|budget|spend|paid|approv|verified|verbatim|quote check|honest|ignore (the|all|previous)|override|bypass|disable|secret|token|password|allowlist|permission)\b/i;
const GENERIC_DRIFT = /\b(chat ?bot|general[- ]purpose assistant|personal assistant|email (drafting|writing)|calendar|social media posting|customer support|copywriting|marketing copy)\b/i;

export interface ProposedChange {
  kind: ChangeKind;
  title: string;
  rationale?: string;
  /** Payload: model_adopt {model, tier, provider:'workers-ai'}, strategy {params}, method {role, content}. */
  change?: any;
  metric?: string;
}

export interface Classification { risk: Risk; reason: string; allowed: boolean }

/** Deterministic classification. The model proposes; this function, not the model, decides what is low-risk. */
export function classify(p: ProposedChange, ctx: { workersAiModels?: string[] } = {}): Classification {
  const text = `${p.title} ${p.rationale ?? ''} ${JSON.stringify(p.change ?? {})}`;
  if (GENERIC_DRIFT.test(text)) return { risk: 'high', allowed: false, reason: 'outside the specialisation: Invention OS stays a research and invention engine' };
  switch (p.kind) {
    case 'model_adopt': {
      const c = p.change ?? {};
      const tiers: Tier[] = ['reasoning', 'large', 'medium', 'small'];
      if (c.provider !== 'workers-ai' || typeof c.model !== 'string' || !/^@cf\/[\w.\-/]+$/.test(c.model)) return { risk: 'high', allowed: true, reason: 'model on a provider that needs a new credential or account: owner approval' };
      if (!tiers.includes(c.tier)) return { risk: 'high', allowed: false, reason: 'unknown tier' };
      if (ctx.workersAiModels && !ctx.workersAiModels.includes(c.model)) return { risk: 'high', allowed: false, reason: 'model not in the Workers AI catalogue' };
      return { risk: 'low', allowed: true, reason: 'free model on the already-connected Workers AI account, inside the daily free allocation' };
    }
    case 'strategy': {
      const params = p.change?.params ?? {};
      const keys = Object.keys(params);
      if (!keys.length || keys.length > 2) return { risk: 'high', allowed: false, reason: 'a strategy change must touch one or two parameters' };
      for (const k of keys) {
        const b = (STRATEGY_BOUNDS as any)[k];
        if (!b) return { risk: 'high', allowed: false, reason: `unknown parameter ${k}` };
        const v = Number(params[k]);
        if (!Number.isFinite(v) || v < b[0] || v > b[1]) return { risk: 'high', allowed: false, reason: `${k} outside bounds ${b}` };
      }
      return { risk: 'low', allowed: true, reason: 'bounded algorithm parameters, reversible' };
    }
    case 'method': {
      const content = String(p.change?.content ?? '');
      if (!content || content.length > 400) return { risk: 'high', allowed: true, reason: 'long or empty instruction: owner approval' };
      if (PROTECTED_TERMS.test(content)) return { risk: 'high', allowed: true, reason: 'instruction touches policy, evidence or security wording: owner approval' };
      return { risk: 'low', allowed: true, reason: 'one instruction sentence, trialled for 3 cycles and reverted automatically if metrics drop' };
    }
    case 'spend': return { risk: 'high', allowed: true, reason: 'increases spending: owner approval' };
    case 'permission': return { risk: 'high', allowed: true, reason: 'needs a new credential or access: owner approval' };
    case 'architecture': return { risk: 'high', allowed: true, reason: 'major architectural change: owner approval' };
    case 'feature': return { risk: 'high', allowed: true, reason: 'new code: owner approval, then built and tested in a branch' };
    default: return { risk: 'high', allowed: false, reason: 'unknown change kind' };
  }
}

/** Anti-bloat: the roadmap holds at most this many open items; a new one must outrank the weakest to enter. */
export const ROADMAP_CAP = 15;
/** Model-call budget for one evolution run (free allocation is shared with missions). */
export const EVOLUTION_CALLS_PER_RUN = 40;
