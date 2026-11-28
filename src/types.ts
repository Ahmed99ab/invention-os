// Core domain types. Every statement carries an epistemic status so the engine
// can never silently promote a guess into a fact.

/** measured: a number produced by running code on real data in the compute lab (with evidence), not a fetched fact. */
export type EpistemicStatus = 'verified' | 'measured' | 'assumption' | 'hypothesis' | 'speculation' | 'refuted';
export type Language = 'ar' | 'en';
export type Effect = 'enables' | 'forbids' | 'limits';

export interface MissionPolicy {
  /** Capabilities the engine must never rely on (ethics, ToS, law). Hypotheses needing them are blocked. */
  forbiddenCapabilities: string[];
  /** Capabilities that cost money. Blocked while budget.usdPerDay is 0, unless a human approves. */
  paidCapabilities: string[];
  budget: { usdPerCycle: number; usdPerDay: number; maxModelCallsPerCycle: number };
  /** Experiment kinds that always need a human approval before running. */
  gatedExperimentKinds: ExperimentKind[];
  /** Domains the research tools may fetch from. */
  fetchAllowlist: string[];
  hypothesesPerCycle: number;
  /** Language for everything the engine writes for the owner (default 'ar'). Research queries stay multilingual. */
  language?: Language;
  /** Confidential (default): no external model provider sees this mission; only Workers AI in the owner's account. */
  confidential?: boolean;
  debateRounds: number;
}

export interface Mission {
  id: string;
  title: string;
  problem: string;
  constraints: string[];
  policy: MissionPolicy;
  /** Niche axes for MAP-Elites, e.g. ["mechanism", "cost_tier"]. Values are free text from agents. */
  domains: string[];
  /** Existing projects the engine may inspect read-only (e.g. GitHub repos). */
  projects: { name: string; repo: string; notes?: string }[];
  project_id?: string | null;
  status: 'active' | 'paused' | 'stopped' | 'solved' | 'infeasible';
  cycle: number;
  created_at: string;
  updated_at: string;
}

/** A workspace: one of the owner's projects, with its own objectives, budget, documents, missions and memory. */
export interface Project {
  id: string;
  name: string;
  description: string;
  objectives: string[];
  status: 'active' | 'archived';
  /** Per-project caps across all its missions, per UTC day. Empty = only mission and global caps apply. */
  budget: { usdPerDay?: number; maxModelCallsPerDay?: number };
  /** Cross-project knowledge flow: isolated (default), share (others may use its verified evidence), receive, both. */
  sharing: 'isolated' | 'share' | 'receive' | 'both';
  repos: { name: string; repo: string; notes?: string }[];
  created_at: string;
  updated_at: string;
}

export interface Source {
  id: string;
  mission_id: string | null;
  url: string;
  title: string | null;
  kind: 'doc' | 'paper' | 'repo' | 'experiment' | 'human' | 'seed' | 'patent';
  content_hash: string | null;
  excerpt: string | null;
  retrieved_at: string;
  quality?: number | null;
}

export interface Claim {
  id: string;
  mission_id: string;
  text: string;
  status: EpistemicStatus;
  capability: string | null;
  effect: Effect | null;
  /** Exact quote from a fetched source. Required for status=verified. */
  quote: string | null;
  source_ids: string[];
  /** Where a human or the engine should check this claim. */
  verify_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface Gap {
  id: string;
  mission_id: string;
  question: string;
  capability: string | null;
  status: 'open' | 'resolved' | 'unresolvable';
  created_cycle: number;
  resolved_cycle: number | null;
  /** Which mechanism raised the question: analysis, blind_spot, feasibility, research, contradiction, seed. */
  origin?: string;
}

export type HypothesisStatus =
  | 'proposed'      // fresh from an agent
  | 'unverified'    // depends on capabilities with no verified evidence yet
  | 'feasible'      // all capabilities verified-enabled, survived critique
  | 'blocked'       // a verified constraint or policy forbids it (proof attached)
  | 'rejected'      // lost the debate / scored too low (reason attached)
  | 'testing'
  | 'validated'
  | 'failed';

export interface Validation {
  metric: string;
  method: string;
  successThreshold: string;
  environment: string;
}

export interface Scores {
  /** Deterministic: share of required capabilities with verified 'enables' evidence. */
  evidence?: number;
  /** Model-judged ordinal 1-5, always with a rationale. Never treated as a probability. */
  feasibility?: number;
  impact?: number;
  cost?: number;          // 1 = cheap, 5 = expensive
  novelty?: number;       // deterministic: 1 - max similarity to archive
  critique?: number;      // debate outcome 0..1 from the judge
  composite?: number;
  rationale?: string;
  /** Title of the conventional answer this idea closely matches (novelty detector), if any. */
  conventional?: string;
  /** Closest prior art found by patent search (empty list = searched, nothing similar found). */
  prior_art?: { id: string; title: string; url: string; date?: string; similarity: number }[];
}

export interface ProofStep {
  capability: string;
  claim_id: string;
  claim_text: string;
  status: EpistemicStatus;
  reason: string;
  source_url?: string | null;
}

export interface Hypothesis {
  id: string;
  mission_id: string;
  parent_ids: string[];
  title: string;
  mechanism: string;
  origin: string;
  cross_domain: string | null;
  required_capabilities: string[];
  implementation: string[];
  validation: Validation;
  niche: string;
  signature: string;
  status: HypothesisStatus;
  status_reason: string | null;
  proof: ProofStep[];
  scores: Scores;
  generation: number;
  visits: number;
  value_sum: number;
  created_cycle: number;
  updated_at: string;
}

export interface Critique {
  id: string;
  hypothesis_id: string;
  agent: string;
  round: number;
  argument: string;
  severity: 'fatal' | 'major' | 'minor';
  claim_ids: string[];
  created_at: string;
}

export type ExperimentKind = 'desk' | 'simulation' | 'prototype' | 'live' | 'compute';

export interface Experiment {
  id: string;
  hypothesis_id: string;
  mission_id: string;
  kind: ExperimentKind;
  plan: string;
  metric: string;
  success_threshold: string;
  environment: string;
  status: 'awaiting_approval' | 'ready' | 'running' | 'passed' | 'failed' | 'cancelled';
  approval_id: string | null;
  result: string | null;
  metric_value: number | null;
  created_at: string;
  updated_at: string;
}

export interface Approval {
  id: string;
  mission_id: string;
  kind: 'experiment' | 'paid_service' | 'production_access' | 'method_change' | 'strategy_change' | 'evolution';
  target_id: string;
  summary: string;
  status: 'pending' | 'approved' | 'denied';
  decided_at: string | null;
  note: string | null;
}

/** A proposed change to the engine's own method (prompt addendum for a role). Trialled before adoption. */
export interface MethodChange {
  id: string;
  mission_id: string;
  role: string;
  content: string;
  rationale: string;
  status: 'pending' | 'trial' | 'adopted' | 'reverted' | 'denied';
  baseline: Metrics | null;
  trial_from_cycle: number | null;
  outcome: string | null;
  created_at: string;
}

/** Outcome metrics. Ideas generated is deliberately not one of them. */
export interface Metrics {
  verified_discoveries: number;   // verified claims found by research (not seeds), plus experiment evidence
  experiments_passed: number;
  experiments_failed: number;
  validated_hypotheses: number;
  prototypes: number;
  infeasibility_proofs: number;
  model_calls: number;
  usd: number;
  discoveries_per_10_calls: number;
}

export type EventType =
  | 'cycle.start' | 'analyze' | 'research' | 'ideate' | 'feasibility'
  | 'debate' | 'score' | 'evolve' | 'plan_experiments' | 'consolidate'
  | 'experiment.result' | 'approval.decided' | 'kernel.drill';

export interface EngineEvent {
  id: string;
  mission_id: string;
  type: EventType;
  payload: Record<string, unknown>;
  status: 'pending' | 'done' | 'failed' | 'deferred';
  attempts: number;
  error: string | null;
  run_after: string;
  created_at: string;
}
