// Deterministic feasibility check against the evidence ledger. No model involved:
// a hypothesis is blocked only by a policy rule or a *verified* forbidding claim, and the proof chain is stored.
import type { Claim, Hypothesis, HypothesisStatus, Mission, ProofStep, Source } from '../types.js';

export interface FeasibilityResult {
  status: Extract<HypothesisStatus, 'blocked' | 'unverified' | 'feasible'>;
  proof: ProofStep[];
  evidence: number;           // share of capabilities with verified 'enables' evidence
  missing: string[];          // capabilities with no verified evidence either way
  reason: string;
}

export function checkFeasibility(h: Pick<Hypothesis, 'required_capabilities'>, claims: Claim[], mission: Mission, sources: Source[] = []): FeasibilityResult {
  const proof: ProofStep[] = [];
  const missing: string[] = [];
  let enabled = 0;
  const url = (c: Claim) => c.verify_url ?? sources.find(s => c.source_ids.includes(s.id))?.url ?? null;
  const caps = [...new Set(h.required_capabilities)];

  for (const cap of caps) {
    if (mission.policy.forbiddenCapabilities.includes(cap)) {
      proof.push({ capability: cap, claim_id: 'policy', claim_text: `Mission policy forbids relying on ${cap}`, status: 'verified', reason: 'forbidden by policy' });
      continue;
    }
    if (mission.policy.paidCapabilities.includes(cap) && mission.policy.budget.usdPerDay <= 0) {
      proof.push({ capability: cap, claim_id: 'policy', claim_text: `${cap} costs money and the budget is 0`, status: 'verified', reason: 'paid capability, zero budget (needs human approval)' });
      continue;
    }
    const cs = claims.filter(c => c.capability === cap);
    const forbids = cs.find(c => c.status === 'verified' && c.effect === 'forbids');
    if (forbids) {
      proof.push({ capability: cap, claim_id: forbids.id, claim_text: forbids.text, status: 'verified', reason: 'verified platform constraint', source_url: url(forbids) });
      continue;
    }
    const enables = cs.find(c => c.status === 'verified' && (c.effect === 'enables' || c.effect === 'limits'));
    if (enables) { enabled++; continue; }
    missing.push(cap);
  }

  const evidence = caps.length ? enabled / caps.length : 0;
  if (proof.length) {
    return { status: 'blocked', proof, evidence, missing, reason: proof.map(p => `${p.capability}: ${p.reason}`).join('; ') };
  }
  if (missing.length) return { status: 'unverified', proof, evidence, missing, reason: `no verified evidence for: ${missing.join(', ')}` };
  return { status: 'feasible', proof, evidence, missing, reason: 'every required capability has verified evidence' };
}

/** Mission-level infeasibility: when no open hypothesis remains, group the blocking evidence by capability. */
export function infeasibilityReport(hyps: Hypothesis[]) {
  const open = hyps.filter(h => !['blocked', 'rejected', 'failed'].includes(h.status));
  const byCap: Record<string, { claim: string; source?: string | null; hypotheses: string[] }> = {};
  for (const h of hyps.filter(h => h.status === 'blocked')) {
    for (const p of h.proof) {
      byCap[p.capability] ??= { claim: p.claim_text, source: p.source_url, hypotheses: [] };
      byCap[p.capability].hypotheses.push(h.title);
    }
  }
  return { infeasible: hyps.length > 0 && open.length === 0, openCount: open.length, blockingConstraints: byCap };
}
