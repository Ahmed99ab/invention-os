// The experiment runner: replications under common random numbers, sequential stopping, a pre-registered verdict
// rule, one-at-a-time sensitivity over every estimated or unknown parameter, optimisation, calibration and the
// full report. Simulated results are never evidence about the real world; every report says so and lists what real
// observation would confirm it.
import { MODELS, compliance, type LabModel } from './models.js';
import { PLATFORMS } from './platforms.js';
import { values, type Param, type ParamSet } from './params.js';
import { Rng, hashSeed } from './rng.js';
import { ci95, welch, mean } from './stats.js';

export const LAB_VERSION = 'lab-1.0';

export interface Arm { name: string; inputs?: Record<string, any>; actions?: string[] }
export interface ExperimentSpec {
  title: string;
  hypothesis: {
    text: string;
    metric: string;                       // a metric the model reports
    treatment: string; control: string;   // arm names
    direction: 'higher' | 'lower';        // the hypothesis says treatment is higher (or lower) than control
    minEffect?: number;                   // smallest difference that matters, in the metric's units (pre-registered)
    relative?: boolean;                   // minEffect is a fraction of the control mean
  };
  model: string; platform?: string;
  base?: Record<string, any>; arms: Arm[];
  overrides?: Record<string, number>;     // parameter values to use instead of the defaults
  seed?: number;
  replications?: { min?: number; max?: number; batch?: number };
  sensitivity?: { params?: string[]; replications?: number; skip?: boolean };
  budget?: { maxMs?: number; maxEvents?: number };
  project_id?: string; mission_id?: string;
}
export type Verdict = 'supported' | 'rejected' | 'inconclusive';

export interface ArmResult { name: string; replications: number; metrics: Record<string, { mean: number; lo: number; hi: number }>; compliance: ReturnType<typeof compliance> }
export interface Report {
  id: string; spec_hash: string; version: string; created_at: string; simulated: true; evidence_status: 'simulated';
  title: string; hypothesis: ExperimentSpec['hypothesis']; model: { id: string; title: { ar: string; en: string } }; platform?: string;
  evidence: { source: string; claim: string; quote?: string; status: string }[];
  assumptions: { name: string; value: number; status: Param['status']; range?: [number, number]; source?: string; note?: string }[];
  unknowns: string[];
  methodology: string;
  parameters: { seed: number; replications: number; base: Record<string, any>; arms: Arm[]; overrides: Record<string, number> };
  arms: ArmResult[];
  comparison: { metric: string; diff: number; ci: [number, number]; p: number; d: number; minEffect: number };
  baseline_verdict: Verdict; verdict: Verdict; verdict_reason: string;
  robustness: { param: string; status: string; at: number; verdict: Verdict; diff: number }[];
  depends_on: string[]; weakened_by: string[];
  uncertainty: string[]; limitations: string[]; recommendations: string[]; validation: string[];
  compliance: { arm: string; issues: ReturnType<typeof compliance> }[];
  cost: { compute_ms: number; simulated_events: number; model_calls: 0; usd: 0; stopped_by_budget: boolean };
}

const stable = (x: any): string => Array.isArray(x) ? `[${x.map(stable).join(',')}]` : x && typeof x === 'object' ? `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${stable(x[k])}`).join(',')}}` : JSON.stringify(x);
export const specHash = (s: ExperimentSpec) => hashSeed(stable({ ...s, title: undefined, project_id: undefined, mission_id: undefined, v: LAB_VERSION })).toString(36);

export function validateSpec(s: ExperimentSpec): string | null {
  const model = MODELS[s.model]; if (!model) return `unknown model ${s.model}; available: ${Object.keys(MODELS).join(', ')}`;
  if (model.needsPlatform && !PLATFORMS[s.platform ?? '']) return `model ${s.model} needs a platform: ${Object.keys(PLATFORMS).join(', ')}`;
  if (!s.arms?.length || s.arms.length > 8) return 'between 1 and 8 arms';
  const names = s.arms.map(a => a.name); if (!names.includes(s.hypothesis.treatment) || !names.includes(s.hypothesis.control)) return 'treatment and control must be arm names';
  if (!model.metrics[s.hypothesis.metric]) return `metric must be one of ${Object.keys(model.metrics).join(', ')}`;
  const size = Number(s.base?.events ?? s.base?.subscribers ?? s.base?.population ?? 0);
  if (size > 2_000_000) return 'at most 2,000,000 virtual events per run';
  return null;
}

/** Runs every arm once per replication with the same seed (common random numbers), so differences are sharper. */
function runArms(model: LabModel, spec: ExperimentSpec, ps: ParamSet, overrides: Record<string, number>, reps: number[], acc: Record<string, Record<string, number>[]>) {
  const platform = spec.platform ? PLATFORMS[spec.platform] : undefined; const v = values(ps, overrides); let events = 0;
  for (const r of reps) for (const a of spec.arms) {
    const out = model.run({ inputs: { ...(spec.base ?? {}), ...(a.inputs ?? {}) }, v, rng: new Rng(hashSeed(`${spec.seed ?? 1}:${r}`)), platform });
    (acc[a.name] ??= []).push(out.metrics); events += out.events;
  }
  return events;
}

function judge(spec: ExperimentSpec, acc: Record<string, Record<string, number>[]>) {
  const h = spec.hypothesis, m = h.metric;
  const c = acc[h.control].map(x => x[m]), t = acc[h.treatment].map(x => x[m]);
  const w = welch(c, t); const sign = h.direction === 'higher' ? 1 : -1;
  const min = (h.relative ? Math.abs(mean(c)) : 1) * (h.minEffect ?? 0);
  const [lo, hi] = w.ciDiff.map(x => x * sign).sort((a, b) => a - b);
  let verdict: Verdict = 'inconclusive';
  // Supported: the interval excludes no effect and the estimate reaches the pre-registered minimum.
  // Rejected: even the optimistic end of the interval falls short of the minimum (or of zero), i.e. the effect is
  // absent, reversed, or too small to matter.
  if (lo > 0 && sign * w.diff >= min) verdict = 'supported';
  else if (hi < min || (min === 0 && hi < 0)) verdict = 'rejected';
  return { verdict, diff: w.diff, ci: w.ciDiff, p: w.p, d: w.d, min };
}

export function runExperiment(spec: ExperimentSpec): Report {
  const err = validateSpec(spec); if (err) throw new Error(err);
  const t0 = Date.now(); const model = MODELS[spec.model]; const platform = spec.platform ? PLATFORMS[spec.platform] : undefined;
  const ps = model.params(platform); const ov = spec.overrides ?? {};
  const minR = Math.max(3, spec.replications?.min ?? 10), maxR = Math.max(minR, Math.min(200, spec.replications?.max ?? 40)), batch = spec.replications?.batch ?? 10;
  const maxMs = spec.budget?.maxMs ?? 60_000, maxEvents = spec.budget?.maxEvents ?? 50_000_000;
  const acc: Record<string, Record<string, number>[]> = {}; let events = 0, n = 0, stopped = false;
  events += runArms(model, spec, ps, ov, Array.from({ length: minR }, (_, i) => i), acc); n = minR;
  let j = judge(spec, acc);
  // Sequential stopping: add replications while the answer is open and the budget allows. The verdict rule is fixed
  // before the data, and the CI is wide at small n, so peeking costs little here; maxR caps it anyway.
  while (j.verdict === 'inconclusive' && n < maxR) {
    if (Date.now() - t0 > maxMs / 2 || events > maxEvents / 2) { stopped = true; break; }
    const add = Math.min(batch, maxR - n); events += runArms(model, spec, ps, ov, Array.from({ length: add }, (_, i) => n + i), acc); n += add; j = judge(spec, acc);
  }

  // Sensitivity: move each estimated or unknown parameter to both ends of its range and re-judge.
  const robustness: Report['robustness'] = [];
  const uncertain = Object.entries(ps).filter(([k, p]) => p.range && (p.status === 'estimated' || p.status === 'unknown') && !(k in ov) && (!spec.sensitivity?.params || spec.sensitivity.params.includes(k)));
  if (!spec.sensitivity?.skip) {
    const sr = Math.max(3, spec.sensitivity?.replications ?? Math.min(n, 8));
    for (const [k, p] of uncertain) for (const at of p.range!) {
      if (Date.now() - t0 > maxMs || events > maxEvents) { stopped = true; break; }
      const a2: Record<string, Record<string, number>[]> = {};
      events += runArms(model, spec, ps, { ...ov, [k]: at }, Array.from({ length: sr }, (_, i) => i), a2);
      const jj = judge(spec, a2); robustness.push({ param: k, status: p.status, at, verdict: jj.verdict, diff: jj.diff });
    }
  }
  // A flip is a decisive verdict turning into the opposite one; a parameter that only makes the answer uncertain at
  // the edge of its range "weakens" it. Inconclusive baselines that become decisive somewhere also count, since the
  // answer then depends on that value.
  const tested = new Set(robustness.map(r => r.param)).size;
  const flips = robustness.filter(r => j.verdict === 'inconclusive' ? r.verdict !== 'inconclusive' : r.verdict !== 'inconclusive' && r.verdict !== j.verdict);
  const weakened = [...new Set(robustness.filter(r => j.verdict !== 'inconclusive' && r.verdict === 'inconclusive').map(r => r.param))];
  const dependsOn = [...new Set(flips.map(f => f.param))];
  let verdict: Verdict = j.verdict, reason: string;
  if (j.verdict === 'inconclusive') reason = `The 95% interval for the difference (${fmt(j.ci[0])} to ${fmt(j.ci[1])}) does not settle the question after ${n} replications.${dependsOn.length ? ` It would become decisive at some values of ${dependsOn.join(', ')}.` : ''}`;
  else if (flips.length) { verdict = 'inconclusive'; reason = `At the default parameters the result is "${j.verdict}", but it changes when ${dependsOn.join(', ')} move within their plausible ranges, so the conclusion depends on values that are estimated or unknown.`; }
  else reason = j.verdict === 'supported'
    ? `"${spec.hypothesis.treatment}" is ${spec.hypothesis.direction} than "${spec.hypothesis.control}" by ${fmt(Math.abs(j.diff))} (difference ${fmt(j.diff)}, 95% CI ${fmt(j.ci[0])} to ${fmt(j.ci[1])}), at least the pre-registered ${fmt(j.min)}, and no tested parameter range reverses this (${tested} of ${uncertain.length} estimated or unknown parameters tested at both ends).`
    : `The effect (${fmt(j.diff)}, 95% CI ${fmt(j.ci[0])} to ${fmt(j.ci[1])}) is in the wrong direction or smaller than the pre-registered ${fmt(j.min)}, and no tested parameter range reverses this.`;
  if (verdict !== 'inconclusive' && weakened.length) reason += ` It becomes uncertain at the edge of the range of ${weakened.join(', ')}.`;

  const arms: ArmResult[] = spec.arms.map(a => ({
    name: a.name, replications: acc[a.name].length,
    metrics: Object.fromEntries(Object.keys(acc[a.name][0]).map(k => { const c = ci95(acc[a.name].map(x => x[k])); return [k, { mean: c.mean, lo: c.lo, hi: c.hi }]; })),
    compliance: compliance(spec.platform, a.actions ?? []),
  }));
  const issues = arms.filter(a => a.compliance.length).map(a => ({ arm: a.name, issues: a.compliance }));
  const assumptions = Object.entries(ps).map(([name, p]) => ({ name, value: ov[name] ?? p.value, status: (name in ov ? 'estimated' : p.status) as Param['status'], range: p.range, source: p.source, note: name in ov ? `override (default ${p.value})` : p.note }));
  const evidence = platform ? [...platform.rateLimits.map(l => ({ source: l.source ?? platform.docs[0], claim: `${l.limit} per ${l.windowSec}s (${l.scope})`, quote: l.quote, status: l.status })), ...platform.rules.map(r => ({ source: r.source ?? platform.docs[0], claim: r.text, quote: r.quote, status: r.status }))] : [];
  const best = (() => { const m = spec.hypothesis.metric, dir = model.metrics[m].better; return [...arms].sort((a, b) => dir === 'higher' ? b.metrics[m].mean - a.metrics[m].mean : a.metrics[m].mean - b.metrics[m].mean); })();
  const recs: string[] = [];
  if (issues.length) recs.push(`Do not use ${issues.map(i => `"${i.arm}"`).join(', ')} in the real world: it breaks ${issues.flatMap(i => i.issues.map(x => x.rule)).join(', ')}, whatever the simulated numbers say.`);
  const okBest = best.find(a => !a.compliance.length);
  if (okBest) recs.push(`Among compliant arms, "${okBest.name}" has the best ${spec.hypothesis.metric} in simulation (${fmt(okBest.metrics[spec.hypothesis.metric].mean)}).`);
  if (verdict === 'inconclusive' && dependsOn.length) recs.push(`Measure ${dependsOn.slice(0, 3).join(', ')} first: the conclusion depends on them, so a small real observation is worth more than more simulation.`);
  if (verdict === 'supported') recs.push('Treat this as a hypothesis worth a small consented real-world test, not as a fact.');
  const unknowns = Object.entries(ps).filter(([, p]) => p.status === 'unknown').map(([k, p]) => `${k}: ${p.note ?? 'not public'} (range ${p.range?.join('–')})`);
  return {
    id: `lab_${specHash(spec)}_${Date.now().toString(36)}`, spec_hash: specHash(spec), version: LAB_VERSION, created_at: new Date().toISOString(), simulated: true, evidence_status: 'simulated',
    title: spec.title, hypothesis: spec.hypothesis, model: { id: model.id, title: model.title }, platform: spec.platform, evidence, assumptions, unknowns,
    methodology: `${model.method} ${n} replications per arm with common random numbers (seed ${spec.seed ?? 1}); Welch comparison of ${spec.hypothesis.metric}; verdict rule fixed before running (minimum effect ${fmt(j.min)}); one-at-a-time sensitivity at both ends of the range of ${tested} of ${uncertain.length} estimated or unknown parameters${stopped ? ' (stopped early by the compute budget)' : ''}.`,
    parameters: { seed: spec.seed ?? 1, replications: n, base: spec.base ?? {}, arms: spec.arms, overrides: ov },
    arms, comparison: { metric: spec.hypothesis.metric, diff: j.diff, ci: j.ci, p: j.p, d: j.d, minEffect: j.min },
    baseline_verdict: j.verdict, verdict, verdict_reason: reason, robustness, depends_on: dependsOn, weakened_by: weakened,
    uncertainty: [
      `Monte Carlo uncertainty: 95% interval for the difference ${fmt(j.ci[0])} to ${fmt(j.ci[1])} over ${n} replications.`,
      `Parameter uncertainty: ${assumptions.filter(a => a.status === 'estimated' || a.status === 'unknown').length} of ${assumptions.length} parameters are estimated or unknown; ${dependsOn.length} change the verdict within their ranges.`,
      'Model uncertainty: the mechanism itself is a simplification; see limitations.',
    ],
    limitations: [...model.limitations, 'This is a simulation. It is not evidence about the real world until compared with real observations.'],
    recommendations: recs, validation: model.validation, compliance: issues,
    cost: { compute_ms: Date.now() - t0, simulated_events: events, model_calls: 0, usd: 0, stopped_by_budget: stopped },
  };
}
const fmt = (x: number) => Math.abs(x) >= 100 ? x.toFixed(0) : Math.abs(x) >= 1 ? x.toFixed(2) : x.toPrecision(3);

/** Grid search over arm inputs: best objective subject to constraints (e.g. spam_rate <= 0.01). */
export function optimize(opts: { model: string; platform?: string; base?: Record<string, any>; space: Record<string, any[]>; objective: string; maximize?: boolean; constraints?: { metric: string; max?: number; min?: number }[]; replications?: number; seed?: number; maxCandidates?: number }) {
  const t0 = Date.now(); const model = MODELS[opts.model]; const platform = opts.platform ? PLATFORMS[opts.platform] : undefined; const v = values(model.params(platform));
  let grid: Record<string, any>[] = [{}];
  for (const [k, vals] of Object.entries(opts.space)) grid = grid.flatMap(g => vals.map(x => ({ ...g, [k]: x })));
  grid = grid.slice(0, opts.maxCandidates ?? 60);
  const reps = opts.replications ?? 5; let events = 0;
  const rows = grid.map(inputs => {
    const runs = Array.from({ length: reps }, (_, r) => { const o = model.run({ inputs: { ...(opts.base ?? {}), ...inputs }, v, rng: new Rng(hashSeed(`${opts.seed ?? 1}:${r}`)), platform }); events += o.events; return o.metrics; });
    const m = Object.fromEntries(Object.keys(runs[0]).map(k => [k, mean(runs.map(x => x[k]))]));
    const ok = (opts.constraints ?? []).every(c => (c.max === undefined || m[c.metric] <= c.max) && (c.min === undefined || m[c.metric] >= c.min));
    return { inputs, metrics: m, feasible: ok };
  });
  const dir = (opts.maximize ?? model.metrics[opts.objective]?.better !== 'lower') ? -1 : 1;
  const ranked = rows.filter(r => r.feasible).sort((a, b) => dir * (a.metrics[opts.objective] - b.metrics[opts.objective]));
  return { best: ranked[0] ?? null, ranked: ranked.slice(0, 10), infeasible: rows.filter(r => !r.feasible).length, candidates: rows.length, simulated: true, cost: { compute_ms: Date.now() - t0, simulated_events: events, usd: 0 } };
}

export interface Observation { metric: string; value: number; n?: number; inputs?: Record<string, any>; source: string; consented: boolean; observed_at?: string }

/** Fits one parameter to real observations by grid search on squared error; the fitted value becomes 'calibrated'. */
export function calibrate(opts: { model: string; platform?: string; base?: Record<string, any>; param: string; observations: Observation[]; grid?: number; replications?: number; seed?: number }) {
  const model = MODELS[opts.model]; const platform = opts.platform ? PLATFORMS[opts.platform] : undefined; const ps = model.params(platform); const p = ps[opts.param];
  if (!p?.range) throw new Error(`parameter ${opts.param} has no range to calibrate over`);
  const obs = opts.observations.filter(o => o.consented);
  if (!obs.length) throw new Error('no consented real observations: calibration needs real data');
  const G = opts.grid ?? 15, reps = opts.replications ?? 4;
  const predict = (val: number, o: Observation) => mean(Array.from({ length: reps }, (_, r) => model.run({ inputs: { ...(opts.base ?? {}), ...(o.inputs ?? {}) }, v: values(ps, { [opts.param]: val }), rng: new Rng(hashSeed(`${opts.seed ?? 1}:${r}`)), platform }).metrics[o.metric]));
  let best = { value: p.value, sse: Infinity };
  for (let i = 0; i < G; i++) {
    const val = p.range[0] + (p.range[1] - p.range[0]) * i / (G - 1);
    const sse = obs.reduce((a, o) => a + (predict(val, o) - o.value) ** 2, 0); if (sse < best.sse) best = { value: val, sse };
  }
  return { param: opts.param, before: p.value, value: best.value, status: 'calibrated' as const, rmse: Math.sqrt(best.sse / obs.length), observations: obs.length, sources: [...new Set(obs.map(o => o.source))] };
}

/** Compares a report's predictions with real observations of the same arm and metric. */
export function comparePredictions(report: Report, observations: Observation[], arm: string) {
  const a = report.arms.find(x => x.name === arm); if (!a) throw new Error(`no arm ${arm}`);
  return observations.filter(o => o.consented && a.metrics[o.metric]).map(o => {
    const pr = a.metrics[o.metric]; const err = o.value - pr.mean;
    return { metric: o.metric, predicted: pr.mean, interval: [pr.lo, pr.hi] as [number, number], observed: o.value, error: err, relative_error: pr.mean ? err / Math.abs(pr.mean) : null, within_interval: o.value >= pr.lo && o.value <= pr.hi, source: o.source };
  });
}

/** Orders candidate experiments by expected value of information per unit of compute, and reuses finished ones. */
export function planQueue(cands: { spec: ExperimentSpec; priorUncertainty?: number; decisionValue?: number }[], done: Set<string>) {
  return cands.map(c => {
    const hash = specHash(c.spec); const size = Number(c.spec.base?.events ?? c.spec.base?.subscribers ?? c.spec.base?.population ?? 1000) * c.spec.arms.length;
    const voi = (c.decisionValue ?? 1) * (c.priorUncertainty ?? 0.5); const cost = Math.log10(10 + size);
    return { ...c, hash, reuse: done.has(hash), score: done.has(hash) ? -1 : voi / cost };
  }).sort((a, b) => b.score - a.score);
}
