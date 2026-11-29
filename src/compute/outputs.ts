// The seven kinds of output, kept apart so that collected facts are never counted as discoveries.
// Each rule is fixed in code and shown with the result, so the owner can see why an item sits where it does.
import type { Store } from '../store/store.js';
import type { Claim, Experiment, Hypothesis } from '../types.js';
import { prereg, type ComputeRun } from './compute.js';

export const OUTPUT_RULES = {
  existing_knowledge: 'A statement checked against a fetched source with a verbatim quote. It was already known; collecting it is research, not discovery.',
  novel_hypotheses: 'An idea the system proposed that is still open (not rejected, not yet tested to a result). Novelty is estimated against the archive and patent search, not proven.',
  executed_experiments: 'An experiment whose code actually ran, with a run record. Simulations are listed separately and flagged.',
  validated_findings: 'A measured result on held-out real data that met a pass mark registered before the run, and beat every baseline.',
  failed_hypotheses: 'An idea rejected by argument or evidence, or refuted by a measured experiment (the column says which).',
  working_prototypes: 'Code that ran end-to-end on the held-out data and produced a measured result, whether or not it met its pass mark.',
  validated_inventions: 'A working prototype behind a validated finding, with no close prior art found, that the owner has reviewed and accepted. The owner review step has no automatic substitute.',
};

/** What kind of evidence each output is. Measured computational results on real data are not experimental (wet-lab)
 *  or clinical validation, and simulations are not measurements of the real world. */
export const EVIDENCE_CLASSES = {
  published_evidence: 'Reported in a published or public source and quoted verbatim. The system collected it; it did not establish it.',
  computational_result: 'Measured by running code on real data in the compute lab (with a run record). It is a computational analysis: an association or a prediction, not an experimental or clinical validation.',
  simulated_result: 'Produced by a simulation or model of the system, not by measuring the real world.',
  unverified_hypothesis: 'An idea that has not been tested to a measured result.',
};
const BUCKET_EVIDENCE: Record<string, keyof typeof EVIDENCE_CLASSES | 'mixed'> = {
  existing_knowledge: 'published_evidence', novel_hypotheses: 'unverified_hypothesis', executed_experiments: 'mixed', validated_findings: 'computational_result',
  failed_hypotheses: 'mixed', working_prototypes: 'computational_result', validated_inventions: 'computational_result',
};

export async function outputs(store: Store, missionId: string) {
  const [claims, hyps, exps, sources] = await Promise.all([
    store.claims(missionId), store.hypotheses(missionId, '1=1', []), store.experiments(missionId), store.list<any>('sources', 'mission_id=?', [missionId]),
  ]);
  const runs = await store.list<ComputeRun>('compute_runs', 'mission_id=?', [missionId], 'created_at');
  const srcKind = new Map(sources.map(s => [s.id, s.kind]));
  const fromExperiment = (c: Claim) => c.source_ids.some(id => srcKind.get(id) === 'experiment');
  const ranIds = new Set(runs.map(r => r.experiment_id));
  const testOk = (exId: string) => runs.find(r => r.experiment_id === exId && r.split === 'test' && r.status === 'ok');
  const hTitle = new Map(hyps.map(h => [h.id, h.title]));
  const exItem = (e: Experiment) => {
    const rs = runs.filter(r => r.experiment_id === e.id);
    return { id: e.id, hypothesis: hTitle.get(e.hypothesis_id) ?? e.hypothesis_id, kind: e.kind, status: e.status, simulated: e.kind === 'simulation',
      evidence_class: e.kind === 'simulation' ? 'simulated_result' : rs.length ? 'computational_result' : 'unverified_hypothesis',
      metric: e.metric, value: e.metric_value, preregistered: prereg(e)?.rule ?? e.success_threshold, result: e.result,
      runs: rs.length, development_versions: new Set(rs.filter(r => r.split === 'dev').map(r => r.iteration)).size, evidence: rs.find(r => r.run_url)?.run_url ?? null };
  };
  const executed = exps.filter(e => ranIds.has(e.id) || (e.kind === 'simulation' && (e.status === 'passed' || e.status === 'failed')));
  const findings = exps.filter(e => e.kind === 'compute' && e.status === 'passed' && testOk(e.id));
  const refutedBy = new Map(exps.filter(e => e.kind === 'compute' && e.status === 'failed' && testOk(e.id)).map(e => [e.hypothesis_id, e]));
  const failed = hyps.filter(h => ['rejected', 'failed', 'blocked'].includes(h.status));
  const prototypes = exps.filter(e => e.kind === 'compute' && testOk(e.id));
  const open = hyps.filter(h => ['proposed', 'unverified', 'feasible', 'testing'].includes(h.status));
  const hItem = (h: Hypothesis) => ({ id: h.id, title: h.title, status: h.status, novelty: h.scores.novelty ?? null, closest_prior_art: h.scores.prior_art?.[0]?.title ?? null, reason: h.status_reason });
  const buckets = {
    existing_knowledge: claims.filter(c => c.status === 'verified' && !fromExperiment(c)).map(c => ({ id: c.id, text: c.text, source: c.verify_url })),
    novel_hypotheses: open.map(h => ({ ...hItem(h), tested: exps.some(e => e.hypothesis_id === h.id && ranIds.has(e.id)) })),
    executed_experiments: executed.map(exItem),
    validated_findings: findings.map(exItem),
    failed_hypotheses: failed.map(h => ({ ...hItem(h), evidence_class: refutedBy.has(h.id) ? 'computational_result' : 'unverified_hypothesis', how: refutedBy.has(h.id) ? 'refuted by a measured experiment' : h.status === 'blocked' ? 'blocked by a verified constraint' : 'rejected by argument or desk evidence (not measured)' })),
    working_prototypes: prototypes.map(e => ({ ...exItem(e), code_sha256: testOk(e.id)!.code_sha256, version: testOk(e.id)!.iteration })),
    validated_inventions: [] as unknown[],
  };
  return { rules: OUTPUT_RULES, evidence_classes: EVIDENCE_CLASSES, bucket_evidence: BUCKET_EVIDENCE, counts: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])), ...buckets };
}
