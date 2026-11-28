// Failure taxonomy: what kind of failure each one was, decided by fixed rules over recorded evidence (error text,
// exit status, measured numbers, hypothesis status). No model is asked, and nothing is written: the taxonomy is a
// view over existing records, so it cannot corrupt them.
//
// The distinction that matters most: only a RESULT failure (a measured number on held-out data) refutes a
// hypothesis. Implementation and resource failures say the idea was never measured; reasoning failures say it was
// argued against, not tested.
import type { Store } from '../store/store.js';
import type { Experiment, Hypothesis } from '../types.js';
import { prereg, type ComputeRun } from './compute.js';

export type Layer = 'implementation' | 'resource' | 'result' | 'evidence' | 'reasoning' | 'simulation' | 'policy';
export interface FailureClass { category: string; layer: Layer; refutes: boolean; advice: string }

export const TAXONOMY: Record<string, FailureClass> = {
  'implementation.dependency': { category: 'implementation.dependency', layer: 'implementation', refutes: false, advice: 'Use only the installed packages and the local model folders listed in the benchmark interface.' },
  'implementation.interface': { category: 'implementation.interface', layer: 'implementation', refutes: false, advice: 'embed() must return a finite float array of shape (number of images, d).' },
  'implementation.crash': { category: 'implementation.crash', layer: 'implementation', refutes: false, advice: 'Read the last line of the traceback and fix that exact cause before changing the idea.' },
  'resource.timeout': { category: 'resource.timeout', layer: 'resource', refutes: false, advice: 'Use a smaller model, a smaller input size or a larger batch; the time limit is fixed.' },
  'resource.memory': { category: 'resource.memory', layer: 'resource', refutes: false, advice: 'Process images in smaller batches under torch.no_grad() and free intermediate tensors.' },
  'result.below_threshold': { category: 'result.below_threshold', layer: 'result', refutes: true, advice: 'Measured below the pre-registered pass mark on held-out data: the hypothesis as stated is refuted.' },
  'result.baseline_not_beaten': { category: 'result.baseline_not_beaten', layer: 'result', refutes: true, advice: 'Measured no better than a simple baseline: the mechanism adds nothing measurable here.' },
  'result.no_gain': { category: 'result.no_gain', layer: 'result', refutes: false, advice: 'Several working versions did not improve the development score: change the idea, not the details.' },
  'evidence.contradicted': { category: 'evidence.contradicted', layer: 'evidence', refutes: false, advice: 'A verified source contradicts a required capability; find a different capability or new evidence.' },
  'policy.blocked': { category: 'policy.blocked', layer: 'policy', refutes: false, advice: 'Forbidden by the mission policy (ethics, terms of service, budget). Do not retry without the owner.' },
  'reasoning.rejected': { category: 'reasoning.rejected', layer: 'reasoning', refutes: false, advice: 'Rejected by argument or desk review, not by measurement. A cheap experiment could still overturn this.' },
  'simulation.rejected': { category: 'simulation.rejected', layer: 'simulation', refutes: false, advice: 'Rejected in a simulation: guides the search, but is not evidence about the real world.' },
};

/** Classify one compute run that did not succeed. */
export function classifyRun(r: Pick<ComputeRun, 'status' | 'error_tail'>): FailureClass {
  const e = r.error_tail ?? '';
  if (r.status === 'timeout') return TAXONOMY['resource.timeout'];
  if (/MemoryError|out of memory|Killed|exit 137|std::bad_alloc/i.test(e)) return TAXONOMY['resource.memory'];
  if (/ModuleNotFoundError|ImportError|No module named|OSError: .*(does not appear to have|not a valid|Can't load|Incorrect path)|from_pretrained|HFValidationError|LocalEntryNotFoundError|offline mode/i.test(e)) return TAXONOMY['implementation.dependency'];
  if (/embed\(\) must return|returned NaN|has no attribute 'embed'|embeddings rows|shape/i.test(e)) return TAXONOMY['implementation.interface'];
  return TAXONOMY['implementation.crash'];
}

/** A stable fingerprint of an error, so the same mistake is recognised across versions and experiments. */
export function errorSignature(tail: string | null | undefined) {
  const lines = String(tail ?? '').trim().split('\n').map(l => l.trim()).filter(Boolean);
  const last = [...lines].reverse().find(l => /^[A-Za-z_.]+(Error|Exception|Exit|Warning)\b|^Killed|^embeddings rows/.test(l)) ?? lines.at(-1) ?? '';
  return last.replace(/0x[0-9a-f]+/gi, '0x').replace(/\d+/g, 'N').replace(/(['"]).*?\1/g, "'…'").slice(0, 160);
}

export function classifyHypothesis(h: Hypothesis, measured?: Experiment): FailureClass | null {
  if (measured) {
    const pr = prereg(measured);
    if (pr && measured.metric_value !== null && measured.metric_value < pr.min) return TAXONOMY['result.below_threshold'];
    return TAXONOMY['result.baseline_not_beaten'];
  }
  if (h.status === 'blocked') return /policy|forbidden|paid|budget|terms/i.test(h.status_reason ?? '') ? TAXONOMY['policy.blocked'] : TAXONOMY['evidence.contradicted'];
  if (h.status === 'rejected') return /simulat|محاكاة/i.test(h.status_reason ?? '') ? TAXONOMY['simulation.rejected'] : TAXONOMY['reasoning.rejected'];
  return null;
}

export interface FailureRecord { kind: 'run' | 'hypothesis' | 'loop'; category: string; layer: Layer; refutes: boolean; hypothesis: string; experiment_id?: string; version?: number; signature?: string; detail: string }

/** Every failure in a mission, classified, plus the repeated mistakes (same signature twice or more). */
export async function failureReport(store: Store, missionId: string) {
  const [hyps, exps] = await Promise.all([store.hypotheses(missionId, '1=1', []), store.experiments(missionId)]);
  const runs = await store.list<ComputeRun>('compute_runs', 'mission_id=?', [missionId], 'created_at');
  const title = new Map(hyps.map(h => [h.id, h.title]));
  const exH = new Map(exps.map(e => [e.id, e.hypothesis_id]));
  const out: FailureRecord[] = [];
  for (const r of runs.filter(r => r.status !== 'ok')) {
    const c = classifyRun(r);
    out.push({ kind: 'run', ...c, hypothesis: title.get(exH.get(r.experiment_id) ?? '') ?? '', experiment_id: r.experiment_id, version: r.iteration, signature: errorSignature(r.error_tail), detail: String(r.error_tail ?? '').trim().split('\n').slice(-3).join(' | ').slice(0, 400) });
  }
  for (const e of exps.filter(e => e.kind === 'compute' && e.status === 'failed')) {
    const measured = runs.some(r => r.experiment_id === e.id && r.split === 'test' && r.status === 'ok');
    if (!measured) out.push({ kind: 'loop', category: 'implementation.no_working_version', layer: 'implementation', refutes: false, hypothesis: title.get(e.hypothesis_id) ?? '', experiment_id: e.id, detail: (e.result ?? '').slice(0, 400) });
  }
  const measuredFail = new Map(exps.filter(e => e.kind === 'compute' && e.status === 'failed' && runs.some(r => r.experiment_id === e.id && r.split === 'test' && r.status === 'ok')).map(e => [e.hypothesis_id, e]));
  for (const h of hyps) {
    const c = classifyHypothesis(h, measuredFail.get(h.id)); if (!c) continue;
    if (!['rejected', 'blocked', 'failed'].includes(h.status)) continue;
    out.push({ kind: 'hypothesis', ...c, hypothesis: h.title, detail: (h.status_reason ?? '').slice(0, 400) });
  }
  const sig = new Map<string, number>();
  for (const f of out) if (f.signature) sig.set(f.signature, (sig.get(f.signature) ?? 0) + 1);
  const byCategory: Record<string, number> = {};
  for (const f of out) byCategory[f.category] = (byCategory[f.category] ?? 0) + 1;
  return {
    taxonomy: TAXONOMY, by_category: byCategory, total: out.length,
    refuting: out.filter(f => f.refutes).length, not_refuting: out.filter(f => !f.refutes).length,
    repeated: [...sig].filter(([, n]) => n >= 2).map(([signature, n]) => ({ signature, times: n, category: out.find(f => f.signature === signature)!.category })),
    failures: out,
  };
}

/** Lessons for the Engineer: the classified failures of earlier experiments on the same benchmark. */
export async function lessons(store: Store, missionId: string, benchmark: string, excludeExperiment: string) {
  const exps = (await store.experiments(missionId)).filter(e => e.kind === 'compute' && e.id !== excludeExperiment && prereg(e)?.benchmark === benchmark);
  if (!exps.length) return [];
  const ids = new Set(exps.map(e => e.id));
  const runs = (await store.list<ComputeRun>('compute_runs', 'mission_id=?', [missionId], 'created_at')).filter(r => ids.has(r.experiment_id) && r.status !== 'ok');
  const seen = new Map<string, { category: string; signature: string; advice: string; times: number }>();
  for (const r of runs) {
    const c = classifyRun(r), s = errorSignature(r.error_tail), k = `${c.category}|${s}`;
    const cur = seen.get(k); if (cur) cur.times++; else seen.set(k, { category: c.category, signature: s, advice: c.advice, times: 1 });
  }
  return [...seen.values()].sort((a, b) => b.times - a.times).slice(0, 8);
}
