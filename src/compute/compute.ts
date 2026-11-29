// Compute lab: real code, run on real benchmark data in an isolated runner, scored by a trusted evaluator.
//
//   plan     the Experimenter pre-registers the metric and the pass mark; the Engineer writes the method (Python)
//   iterate  the runner executes the method on the development split and reports what happened (numbers, or the
//            error); the Engineer studies every attempt so far and writes the next version
//   final    the best development version runs once on the held-out test split, next to the baselines; the engine
//            (not a model) compares the measured number with the pre-registered pass mark
//
// Nothing here is a prediction: every number comes from the runner's evaluator, with the run's URL, the code's
// hash and the data's hash. A method that never runs is an implementation failure, not a refuted hypothesis.
import { ask } from '../agents/roles.js';
import type { Engine } from '../engine/engine.js';
import { backprop } from '../engine/search.js';
import type { Experiment, Hypothesis, Mission } from '../types.js';
import { now, sha256, uid } from '../util.js';
import { benchmarks, benchmarkFor, better, metricDef, templateFor, type Benchmark } from './benchmarks.js';
import { designStudy, studies, type GeoFetch } from './studies.js';
import { acquiredModules, missingModule, noteCrash, requestCapability } from './acquire.js';
import { noteToolUse } from './tools.js';

export const MAX_ITERATIONS = 6;
export const PLATEAU = 3;            // stop after this many working versions without a gain of MIN_GAIN
export const MIN_GAIN = 0.005;

/** Pre-registration. threshold with direction (at least, for higher-is-better metrics; at most, for lower). Older
 *  records carry only min (higher is better). */
export interface Prereg { benchmark: string; metric: string; threshold?: number; better?: 'higher' | 'lower'; min?: number; split: 'test'; rule: string; registered_at: string }
/** Whatever the plug-in's evaluator measured: numeric metrics by id, optional ci95 per metric, a sample description. */
export interface Metrics { [metric: string]: any; ci95?: Record<string, [number, number]>; sample?: string; chance?: number }
const passMark = (pr: Prereg) => pr.threshold ?? pr.min ?? 0;
const direction = (pr: Prereg) => pr.better ?? 'higher';
export interface IterationReport {
  iteration: number; status: 'ok' | 'error' | 'timeout'; code_sha256: string; metrics?: Metrics | null;
  baselines?: Record<string, Metrics> | null; error_tail?: string; log_tail?: string; seconds?: number;
  env?: Record<string, unknown>; data_sha256?: string; run_url?: string;
}
export interface ComputeRun extends IterationReport { id: string; experiment_id: string; mission_id: string; split: 'dev' | 'test'; created_at: string }

const MAX_CODE = 20_000;
const clip = (s: unknown, n: number) => String(s ?? '').slice(-n);
const codeName = (exId: string, v: number) => `${exId}-v${v}.py`;

export function prereg(ex: Experiment): Prereg | null { try { const p = JSON.parse(ex.success_threshold); return p?.benchmark ? p : null; } catch { return null; } }

async function code(engine: Engine, exId: string, v: number): Promise<string | null> {
  return (await engine.store.list<any>('artifacts', "kind='method' AND name=?", [codeName(exId, v)]))[0]?.content ?? null;
}
async function saveCode(engine: Engine, ex: Experiment, v: number, text: string) {
  await engine.store.addArtifact({ mission_id: ex.mission_id, hypothesis_id: ex.hypothesis_id, kind: 'method', name: codeName(ex.id, v), content: text.slice(0, MAX_CODE) });
}
export function runs(engine: Engine, exId: string) {
  return engine.store.list<ComputeRun>('compute_runs', 'experiment_id=?', [exId], 'iteration, created_at');
}

const extractCode = (r: any) => String(r?.code ?? r?.python ?? r?.method ?? '').replace(/^```(?:python)?\n?|```\s*$/g, '');

/** The Experimenter pre-registers; the Engineer writes version 1. Hypotheses that a benchmark can test get a
 *  compute experiment even when an earlier desk study exists, because a measurement settles more than reading. */
export async function planCompute(engine: Engine, m: Mission, limit = 2, geo?: GeoFetch) {
  const fixed = await benchmarkFor(engine.store, m), tpl = await templateFor(engine.store, m);
  const reg = await benchmarks(engine.store);
  const own = Object.values(await studies(engine)).filter(st => st.mission_id === m.id && st.status !== 'unusable' && reg[st.id]).map(st => reg[st.id]);
  const options = [...(fixed ? [fixed] : []), ...own];
  if (!options.length && !(tpl && geo)) return { benchmark: null, planned: [] as string[] };
  const exps = await engine.store.experiments(m.id);
  // A hypothesis whose study could not be built (cancelled) may get another study, at most twice.
  const tested = new Set(exps.filter(e => e.kind === 'compute' && e.status !== 'cancelled').map(e => e.hypothesis_id));
  const tries = (id: string) => exps.filter(e => e.kind === 'compute' && e.hypothesis_id === id && e.status === 'cancelled').length;
  const hyps = (await engine.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible','testing')"))
    .filter(h => !tested.has(h.id) && tries(h.id) < 3).sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0)).slice(0, limit);
  const planned: string[] = [], used = new Set<string>();
  for (const h of hyps) {
    const bench = await chooseBenchmark(engine, m, h, options, tpl && geo ? { tpl, geo } : null);
    if (typeof bench === 'string') { await engine.store.decide(m.id, m.cycle, 'experimenter', 'no benchmark for hypothesis', `"${h.title}": ${bench}`); continue; }
    if (!options.some(o => o.id === bench.id)) options.push(bench);
    used.add(bench.id);
    const d = await ask<{ applicable: boolean; reason: string; plan: string; control: string; metric: string; threshold?: number; min?: number; rationale: string }>(engine.sup, 'experimenter', m,
      `Can this hypothesis be tested by running code on the benchmark below? If yes, pre-register the test NOW, before any result exists: the metric (one of ${bench.metrics.map(x => `${x.id} (${x.better} is better)`).join(', ')}; ${bench.primary} is the main one) and the pass mark on the held-out test split that would count as support: a value the metric must reach (at least, when higher is better; at most, when lower is better), on the metric's own scale (shares and gaps as fractions, e.g. 0.05 for 5%). Base the pass mark on what would be useful for the mission, not on what you expect to get. The method must also beat every baseline (${bench.baselines.join(', ')}); that rule is fixed.
Return {"applicable": boolean, "reason": string, "plan": string, "control": string, "metric": string, "threshold": number, "rationale": string}.`,
      { hypothesis: { title: h.title, mechanism: h.mechanism, validation: h.validation }, benchmark: { id: bench.id, task: bench.task, data: bench.data, metrics: bench.metrics, baselines: bench.baselines } }, 1500);
    if (!d?.applicable) { await engine.store.decide(m.id, m.cycle, 'experimenter', 'not testable on benchmark', `"${h.title}": ${d?.reason ?? 'no reason given'}`); continue; }
    const metric = bench.metrics.some(x => x.id === d.metric) ? d.metric : bench.primary;
    const def = metricDef(bench, metric);
    const raw = Number(d.threshold ?? d.min);
    if (!Number.isFinite(raw)) { await engine.store.decide(m.id, m.cycle, 'experimenter', 'no pass mark', `"${h.title}": the pre-registration had no numeric pass mark; not planned`); continue; }
    const threshold = def.format === 'percent' ? Math.min(def.better === 'lower' ? 10 : 1, Math.max(0, raw)) : raw;
    const op = def.better === 'lower' ? '<=' : '>=';
    const pr: Prereg = { benchmark: bench.id, metric, threshold, better: def.better, split: 'test', rule: `${metric} on the held-out test split ${op} ${threshold} and ${def.better === 'lower' ? 'below' : 'above'} every baseline`, registered_at: now() };
    const ex = await engine.store.addExperiment({
      hypothesis_id: h.id, mission_id: m.id, kind: 'compute', plan: `${d.plan}\nControl: ${d.control}\nPass mark rationale: ${d.rationale}`,
      metric, success_threshold: JSON.stringify(pr), environment: `compute lab: ${bench.id} on a disposable GitHub Actions runner, sandboxed (no network, no secrets, no labels)`,
      status: 'ready', approval_id: null, result: null, metric_value: null,
    });
    const v1 = await writeMethod(engine, m, h, bench, ex, []);
    await saveCode(engine, ex, 1, v1.code);
    await engine.store.patchHypothesis(h.id, { status: 'testing' });
    await engine.store.decide(m.id, m.cycle, 'experimenter', 'pre-registered compute experiment', `"${h.title}": ${pr.rule}. Engineer wrote version 1${v1.notes ? `: ${v1.notes}` : ''}`);
    planned.push(ex.id);
  }
  return { benchmark: [...used][0] ?? fixed?.id ?? null, benchmarks: [...used], planned };
}

/** Which benchmark tests this hypothesis: the only one there is, one the Experimenter picks, or a new study it designs. */
async function chooseBenchmark(engine: Engine, m: Mission, h: Hypothesis, options: Benchmark[], design: { tpl: Benchmark; geo: GeoFetch } | null): Promise<Benchmark | string> {
  if (options.length === 1 && !design) return options[0];
  const c = await ask<{ benchmark: string; reason: string }>(engine.sup, 'experimenter', m,
    `Which benchmark can test this hypothesis best? Pick one by id${design ? ', or answer "new_study" when none of them measures what the hypothesis is about and a new study on other public single-cell data would' : ''}.
Return {"benchmark": string, "reason": string}.`,
    { hypothesis: { title: h.title, mechanism: h.mechanism }, benchmarks: options.map(b => ({ id: b.id, title: b.title, task: b.task.slice(0, 600), data: b.data.slice(0, 600) })) }, 400);
  const pick = options.find(o => o.id === c?.benchmark);
  if (pick) return pick;
  if (design && (c?.benchmark === 'new_study' || !options.length)) return designStudy(engine, m, h, design.tpl, design.geo);
  return options[0] ?? 'no benchmark chosen';
}

/** What the lab learned in this mission's earlier compute experiments: each one's hypothesis, benchmark, verdict and
 *  numbers, and the code of the best measured method on the same benchmark family, so a new method starts from the
 *  lab's best rather than from nothing. Built from stored runs only: no model writes it. */
export async function notebook(engine: Engine, m: Mission, ex: Experiment, bench: Benchmark) {
  const reg = await benchmarks(engine.store), family = (id: string) => reg[id]?.template ?? id;
  const done = (await engine.store.experiments(m.id)).filter(e => e.kind === 'compute' && e.id !== ex.id && (e.status === 'passed' || e.status === 'failed'));
  const entries = [];
  let bestPrior: { ex: Experiment; v: number; value: number; sign: number } | null = null;
  for (const e of done.slice(-12)) {
    const pr = prereg(e); if (!pr) continue;
    const rs = await runs(engine, e.id), b = best(rs, pr), fin = rs.find(r => r.split === 'test');
    const h = await engine.store.get<Hypothesis>('hypotheses', e.hypothesis_id);
    entries.push({ hypothesis: h?.title ?? '', benchmark: pr.benchmark, verdict: e.status, preregistered: pr.rule,
      best_dev: b?.metrics?.[pr.metric] ?? null, held_out_test: fin?.metrics?.[pr.metric] ?? null, versions: rs.filter(r => r.split === 'dev').length,
      result: String(e.result ?? '').slice(0, 300) });
    const v = fin?.metrics?.[pr.metric], sign = direction(pr) === 'lower' ? -1 : 1;
    if (b && family(pr.benchmark) === family(bench.id) && Number.isFinite(v) && pr.metric === (prereg(ex)?.metric ?? pr.metric) && (!bestPrior || sign * v > bestPrior.sign * bestPrior.value)) bestPrior = { ex: e, v: b.iteration, value: v, sign };
  }
  const code0 = bestPrior ? await code(engine, bestPrior.ex.id, bestPrior.v) : null;
  return { earlier_experiments: entries, best_prior_method: code0 ? { experiment: bestPrior!.ex.id, held_out_value: bestPrior!.value, note: 'measured on another hypothesis or study; reuse what helps, the evaluator judges this one afresh', code: code0.slice(0, 6000) } : null };
}

const PKG_HINT = `\nOnly what the interface lists and what acquired_capabilities lists can be used. If an established open-source capability the lab lacks would clearly serve this hypothesis better, ask for it in needs: kind "package" (query = its PyPI name), "model" or "dataset" (query = Hugging Face search words; only safetensors/ONNX weights and plain data files are taken, read offline from the given folder), or "software" (query = GitHub search words; used only if the project publishes a vetted Python package). The lab vets it by fixed rules and may add it for a LATER version. This version must run without it.`;

async function writeMethod(engine: Engine, m: Mission, h: Hypothesis, bench: Benchmark, ex: Experiment, history: ComputeRun[]) {
  const attempts = history.filter(r => r.split === 'dev').map(r => ({
    version: r.iteration, status: r.status, measured_on_dev: r.metrics ? Object.fromEntries(bench.metrics.map(d => [d.id, r.metrics![d.id]])) : null,
    seconds: r.seconds, error: r.status !== 'ok' ? clip(r.error_tail, 1500) : undefined,
  }));
  const last = history.filter(r => r.split === 'dev').at(-1);
  const prev = last ? await code(engine, ex.id, last.iteration) : null;
  const base = history.find(r => r.baselines)?.baselines ?? null;
  const r = await ask<any>(engine.sup, 'engineer', m,
    history.length
      ? `Improve the method. Study every attempt below: its measured development results, or the exact error it raised. If the last version crashed, fix the cause. If it ran, change ONE idea that should ${direction(prereg(ex)!) === 'lower' ? 'lower' : 'raise'} ${prereg(ex)?.metric ?? bench.primary}, and say why. Never print or invent results: the evaluator measures them.
Return {"analysis": string, "change": string, "code": string, "needs"?: {"kind": "package"|"model"|"dataset"|"software", "query": string, "why": string}} where code is the complete new Python module.${PKG_HINT}`
      : `Write the first version of a method that tests the hypothesis on this benchmark. Start with the simplest faithful implementation of the hypothesis.
Return {"notes": string, "code": string, "needs"?: {"kind": "package"|"model"|"dataset"|"software", "query": string, "why": string}} where code is the complete Python module.${PKG_HINT}`,
    { hypothesis: { title: h.title, mechanism: h.mechanism }, interface: bench.interface, task: bench.task, metrics: bench.metrics, preregistered: prereg(ex), baselines_on_dev: base, attempts, last_version_code: prev, lab_notebook: await notebook(engine, m, ex, bench), acquired_capabilities: await acquiredModules(engine) }, 3500);
  const need = r?.needs ?? (r?.needs_package ? { kind: 'package', query: r.needs_package.name, why: r.needs_package.why } : null);
  if (need && typeof need.query === 'string') {
    const kind = need.kind === 'model' || need.kind === 'dataset' || need.kind === 'software' ? need.kind : 'package';
    const a = await requestCapability(engine, { kind, query: need.query, ...(kind === 'package' ? { package: need.query, module: String(need.module ?? need.query).replace(/-/g, '_') } : {}), reason: `engineer for ${ex.id}: ${String(need.why ?? '').slice(0, 300)}`, experiment: ex.id, benchmark: bench.id, mission: m.id });
    if (a) await engine.store.decide(m.id, m.cycle, 'engineer', 'asked for a capability', `${a.need}: ${a.reason}`);
  }
  return { code: extractCode(r), notes: String(r?.change ?? r?.notes ?? '').slice(0, 300), analysis: String(r?.analysis ?? '').slice(0, 600) };
}

/** Ready and running compute experiments, with the newest version of their code, for the runner. When the newest
 *  version has already run (the loop stopped), the runner goes straight to the held-out test with best_iteration. */
export async function computeQueue(engine: Engine) {
  const list = await engine.store.list<Experiment>('experiments', "kind='compute' AND status IN ('ready','running')");
  const reg = await benchmarks(engine.store), allStudies = await studies(engine);
  const out = [];
  for (const ex of list) {
    const pr = prereg(ex); if (!pr || !reg[pr.benchmark]) continue;
    const versions = (await engine.store.list<any>('artifacts', "kind='method' AND name LIKE ?", [`${ex.id}-v%.py`]))
      .map(a => ({ v: Number(/-v(\d+)\.py$/.exec(a.name)?.[1] ?? 0), content: String(a.content) })).sort((x, y) => x.v - y.v);
    const latest = versions.at(-1); if (!latest) continue;
    const done = await runs(engine, ex.id);
    const h = await engine.store.get<Hypothesis>('hypotheses', ex.hypothesis_id);
    if (ex.status === 'ready') await engine.store.update('experiments', ex.id, { status: 'running', updated_at: now() });
    const b = best(done, pr);
    const bench = reg[pr.benchmark], st = bench.template ? allStudies[pr.benchmark] : undefined;
    out.push({
      id: ex.id, benchmark: pr.benchmark, plugin: bench.template ?? pr.benchmark,
      study: st ? { id: st.id, cell_type: st.cell_type, dev: st.dev, test: st.test } : null, preregistered: pr, hypothesis: h?.title ?? '', max_iterations: MAX_ITERATIONS,
      iteration: latest.v, code: latest.content, code_sha256: await sha256(latest.content),
      already_ran: done.some(r => r.split === 'dev' && r.iteration === latest.v),
      best_iteration: b?.iteration ?? null, best_code: b ? versions.find(x => x.v === b.iteration)?.content ?? null : null,
    });
  }
  return out;
}

function best(rs: ComputeRun[], pr: Prereg) {
  const sign = direction(pr) === 'lower' ? -1 : 1;
  return rs.filter(r => r.split === 'dev' && r.status === 'ok' && r.metrics && Number.isFinite(r.metrics[pr.metric]))
    .sort((a, b) => sign * (b.metrics![pr.metric] - a.metrics![pr.metric]) || (a.iteration - b.iteration))[0] ?? null;
}

async function record(engine: Engine, ex: Experiment, split: 'dev' | 'test', p: IterationReport) {
  const row = {
    id: uid('cr'), experiment_id: ex.id, mission_id: ex.mission_id, iteration: Number(p.iteration) || 0, split, status: (['ok', 'error', 'timeout'] as const).includes(p.status) ? p.status : 'error',
    code_sha256: String(p.code_sha256 ?? ''), metrics: p.metrics ?? null, baselines: p.baselines ?? null, error_tail: clip(p.error_tail, 4000), log_tail: clip(p.log_tail, 4000),
    seconds: Number(p.seconds) || null, env: p.env ?? null, data_sha256: p.data_sha256 ?? null, run_url: p.run_url ?? null, created_at: now(),
  };
  await engine.store.insert('compute_runs', row as any);
  return row;
}

/** One development run came back. Record it, then either hand the runner the next version or say stop. */
export async function computeIteration(engine: Engine, exId: string, p: IterationReport) {
  const ex = await engine.store.get<Experiment>('experiments', exId);
  if (!ex || ex.kind !== 'compute') return { error: 'no such compute experiment', status: 404 };
  if (!['ready', 'running'].includes(ex.status)) return { error: `experiment is ${ex.status}`, status: 409 };
  const stored = await code(engine, ex.id, p.iteration);
  if (!stored || (await sha256(stored)) !== p.code_sha256) return { error: 'code hash does not match the stored version', status: 409 };
  const m = (await engine.store.mission(ex.mission_id))!; const pr = prereg(ex)!;
  await record(engine, ex, 'dev', p);
  // A crash on a missing module is a capability gap: the lab vets and may acquire the package for a later run.
  const missing = p.status === 'error' ? missingModule(String(p.error_tail ?? '')) : null;
  if (p.status === 'error') {
    const off = await noteCrash(engine, String(p.error_tail ?? ''));
    if (off.length) await engine.store.decide(m.id, m.cycle, 'compute_lab', 'capability disabled', `${off.join(', ')}: crashed in ${off.length > 1 ? 'their' : 'its'} own code repeatedly; the previous working version, if any, is used again`);
  }
  if (missing) {
    const a = await requestCapability(engine, { module: missing, reason: `version ${p.iteration} of ${ex.id} (${pr.benchmark}) imports ${missing}, which the sandbox lacks`, experiment: ex.id, benchmark: pr.benchmark, mission: m.id });
    if (a) await engine.store.decide(m.id, m.cycle, 'compute_lab', 'capability gap', `${missing} is not installed; acquisition ${a.id} requested (vetted by fixed rules before any install)`);
  }
  const all = await runs(engine, ex.id); const dev = all.filter(r => r.split === 'dev');
  const okRuns = dev.filter(r => r.status === 'ok' && r.metrics && Number.isFinite(r.metrics[pr.metric]));
  const top = best(all, pr);
  const bench = (await benchmarks(engine.store))[pr.benchmark];
  if (!bench) return { error: `benchmark ${pr.benchmark} is not registered`, status: 409 };
  await engine.store.decide(m.id, m.cycle, 'compute_lab', `ran version ${p.iteration} (${p.status})`,
    p.status === 'ok' && p.metrics ? `${pr.metric} on development split ${Number(p.metrics[pr.metric]).toFixed(4)} (measured, ${p.seconds ?? '?'} s)` : `failed: ${clip(p.error_tail, 300)}`);
  // Stop rules (fixed in code): the iteration budget, or PLATEAU working versions in a row with no gain.
  let stop: string | null = null;
  if (p.iteration >= MAX_ITERATIONS) stop = `reached ${MAX_ITERATIONS} versions`;
  else if (okRuns.length > PLATEAU) {
    const recent = okRuns.slice(-PLATEAU), before = okRuns.slice(0, -PLATEAU);
    // Gains are measured in the better direction: higher for accuracy-like metrics, lower for gaps and errors.
    const sign = direction(pr) === 'lower' ? -1 : 1;
    const prior = Math.max(...before.map(r => sign * r.metrics![pr.metric]));
    if (Math.max(...recent.map(r => sign * r.metrics![pr.metric])) < prior + MIN_GAIN) stop = `no gain of ${MIN_GAIN} in the last ${PLATEAU} working versions`;
  }
  if (stop) return { done: true, reason: stop, best_iteration: top?.iteration ?? null };
  const h = (await engine.store.get<Hypothesis>('hypotheses', ex.hypothesis_id))!;
  const next = await writeMethod(engine, m, h, bench, ex, all);
  if (!next.code.includes(`def ${bench.entrypoint}`)) return { done: true, reason: `the engineer did not return a module with ${bench.entrypoint}()`, best_iteration: top?.iteration ?? null };
  await saveCode(engine, ex, p.iteration + 1, next.code);
  await engine.store.decide(m.id, m.cycle, 'engineer', `wrote version ${p.iteration + 1}`, `${next.analysis ? next.analysis + ' ' : ''}Change: ${next.notes}`.slice(0, 900));
  const c = (await code(engine, ex.id, p.iteration + 1))!;
  return { done: false, iteration: p.iteration + 1, code: c, code_sha256: await sha256(c) };
}

/** The held-out measurement. The engine compares it with the pre-registered rule; no model is asked. */
export async function computeFinal(engine: Engine, exId: string, p: IterationReport & { reason?: string }) {
  const ex = await engine.store.get<Experiment>('experiments', exId);
  if (!ex || ex.kind !== 'compute') return { error: 'no such compute experiment', status: 404 };
  if (!['ready', 'running'].includes(ex.status)) return { error: `experiment is ${ex.status}`, status: 409 };
  const m = (await engine.store.mission(ex.mission_id))!; const pr = prereg(ex)!;
  const h = await engine.store.get<Hypothesis>('hypotheses', ex.hypothesis_id);
  const ar = (m.policy.language ?? 'ar') === 'ar';
  if (p.status !== 'ok' || !p.metrics) {
    // No version ran: the idea was never measured. Record an implementation failure; the hypothesis stays open.
    await record(engine, ex, 'test', { ...p, status: p.status === 'ok' ? 'error' : p.status });
    const why = `No working version after ${(await runs(engine, ex.id)).filter(r => r.split === 'dev').length} attempts (${p.reason ?? 'every version failed'}). Implementation failure: the hypothesis was not measured.`;
    await engine.store.update('experiments', ex.id, { status: 'failed', result: why, metric_value: null, updated_at: now() });
    if (h) await engine.store.patchHypothesis(h.id, { status_reason: why });
    await engine.store.decide(m.id, m.cycle, 'compute_lab', 'implementation failed', why);
    return { ok: true, passed: false, measured: false };
  }
  const stored = await code(engine, ex.id, p.iteration);
  if (!stored || (await sha256(stored)) !== p.code_sha256) return { error: 'code hash does not match the stored version', status: 409 };
  await record(engine, ex, 'test', p);
  const bench = (await benchmarks(engine.store))[pr.benchmark];
  const def = bench ? metricDef(bench, pr.metric) : { id: pr.metric, meaning: pr.metric, better: direction(pr), format: 'percent' as const };
  const value = Number(p.metrics[pr.metric]);
  if (!Number.isFinite(value)) return { error: `the measurement has no ${pr.metric}`, status: 422 };
  const baseVals = Object.entries(p.baselines ?? {}).map(([k, v]) => [k, Number(v[pr.metric])] as const);
  const beats = baseVals.every(([, v]) => better(def, value, v));
  const meets = direction(pr) === 'lower' ? value <= passMark(pr) : value >= passMark(pr);
  const passed = meets && beats;
  const ci = p.metrics.ci95?.[pr.metric];
  const fmtOf = (d: { format?: string }) => (x: number) => d.format === 'number' ? (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(3)) : (x * 100).toFixed(1) + '%';
  const fmt = fmtOf(def);
  const others = (bench?.metrics ?? []).filter(d => d.id !== pr.metric && Number.isFinite(Number(p.metrics![d.id]))).map(d => `${d.id} ${fmtOf(d)(Number(p.metrics![d.id]))}`);
  const result = `MEASURED on the held-out test split: ${p.metrics.sample ?? 'see evidence'} (${pr.benchmark}, version ${p.iteration}): ${pr.metric} ${fmt(value)}${ci ? ` (95% CI ${fmt(ci[0])} to ${fmt(ci[1])})` : ''}${others.length ? `; ${others.join('; ')}` : ''}${Number.isFinite(p.metrics.chance) ? `; chance ${fmt(Number(p.metrics.chance))}` : ''}. `
    + `Baselines: ${baseVals.map(([k, v]) => `${k} ${fmt(v)}`).join(', ') || 'none'}. Pre-registered: ${pr.rule}. ${passed ? 'Passed.' : !meets ? 'Failed: did not reach the pass mark.' : 'Failed: did not beat every baseline.'}`;
  await engine.store.update('experiments', ex.id, { status: passed ? 'passed' : 'failed', result, metric_value: value, updated_at: now() });
  // Which registered scientific tools this measured result used, and how it compared with the best baseline.
  const sign = def.better === 'lower' ? -1 : 1;
  const bestBase = baseVals.length ? baseVals.map(([, v]) => v).reduce((a, b) => (sign * b > sign * a ? b : a)) : null;
  const toolsUsed = await noteToolUse(engine.store, stored, { experiment: ex.id, benchmark: pr.benchmark, metric: pr.metric, value, best_baseline: bestBase, better: def.better, passed, run_url: p.run_url ?? null });
  if (h) {
    await engine.store.patchHypothesis(h.id, { status: passed ? 'validated' : 'failed', status_reason: result });
    for (const [id, patch] of backprop(h.id, passed ? 1 : 0, await engine.store.hypotheses(m.id))) await engine.store.patchHypothesis(id, patch);
  }
  const src = await engine.store.addSource({ mission_id: m.id, url: p.run_url ?? `compute:${ex.id}`, title: `Compute run ${ex.id} v${p.iteration}`, kind: 'experiment', content_hash: p.code_sha256, excerpt: result.slice(0, 300) });
  await engine.store.addClaim({ mission_id: m.id, text: `${ar ? 'نتيجة مقيسة' : 'Measured result'}: "${h?.title ?? ex.id}": ${result}`, status: 'measured', capability: null, effect: null, quote: null, source_ids: [src.id], verify_url: p.run_url ?? null });
  await engine.store.addArtifact({ mission_id: m.id, hypothesis_id: ex.hypothesis_id, kind: 'evidence', name: `${ex.id}-evidence.json`, content: JSON.stringify({ preregistered: pr, final: p, development: (await runs(engine, ex.id)).filter(r => r.split === 'dev').map(r => ({ iteration: r.iteration, status: r.status, metrics: r.metrics, seconds: r.seconds, code_sha256: r.code_sha256 })) }, null, 1) });
  await engine.store.decide(m.id, m.cycle, 'compute_lab', passed ? 'experiment passed (measured)' : 'experiment failed (measured)', result.slice(0, 900));
  await engine.store.emit(m.id, 'cycle.start');
  return { ok: true, passed, measured: true, value, tools_used: toolsUsed };
}

/** Whether the compute lab has work the engine itself should start a runner for: an experiment ready or running, a
 *  study whose data is not built yet, or an active mission with untested hypotheses and a benchmark or study
 *  template that fits it. Read-only; no model calls. */
export async function computeWorkDue(store: Engine['store']): Promise<string | null> {
  const open = await store.list<Experiment>('experiments', "kind='compute' AND status IN ('ready','running')");
  if (open.length) return `${open.length} compute experiment(s) ready or running`;
  for (const m of (await store.missions()).filter(x => x.status === 'active')) {
    if (!(await benchmarkFor(store, m)) && !(await templateFor(store, m))) continue;
    const exps = await store.experiments(m.id);
    const tested = new Set(exps.filter(e => e.kind === 'compute' && e.status !== 'cancelled').map(e => e.hypothesis_id));
    const untested = (await store.hypotheses(m.id, "status IN ('proposed','unverified','feasible','testing')")).filter(h => !tested.has(h.id));
    if (untested.length) return `${untested.length} untested hypothesis(es) in "${m.title.slice(0, 60)}"`;
  }
  return null;
}
