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
import { BENCHMARKS, benchmarkFor, type Benchmark } from './benchmarks.js';
import { classifyRun, errorSignature, lessons } from './failures.js';

export const MAX_ITERATIONS = 6;
export const PLATEAU = 3;            // stop after this many working versions without a gain of MIN_GAIN
export const MIN_GAIN = 0.005;

export interface Prereg { benchmark: string; metric: 'top1' | 'top5' | 'mrr'; min: number; split: 'test'; rule: string; registered_at: string }
export interface Metrics { top1: number; top5: number; mrr: number; ci95?: Record<string, [number, number]>; queries?: number; gallery?: number; chance_top1?: number }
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
export async function planCompute(engine: Engine, m: Mission, limit = 2) {
  const bench = benchmarkFor(m); if (!bench) return { benchmark: null, planned: [] as string[] };
  const exps = await engine.store.experiments(m.id);
  const tested = new Set(exps.filter(e => e.kind === 'compute').map(e => e.hypothesis_id));
  const hyps = (await engine.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible','testing')"))
    .filter(h => !tested.has(h.id)).sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0)).slice(0, limit);
  const planned: string[] = [];
  for (const h of hyps) {
    const d = await ask<{ applicable: boolean; reason: string; plan: string; control: string; metric: Prereg['metric']; min: number; rationale: string }>(engine.sup, 'experimenter', m,
      `Can this hypothesis be tested by running code on the benchmark below? If yes, pre-register the test NOW, before any result exists: the primary metric (one of ${bench.metrics.map(x => x.id).join(', ')}) and the minimum value on the held-out test split that would count as support (a number between 0 and 1). Base the pass mark on what would be useful for the mission, not on what you expect to get. The method must also beat every baseline (${bench.baselines.join(', ')}); that rule is fixed.
Return {"applicable": boolean, "reason": string, "plan": string, "control": string, "metric": string, "min": number, "rationale": string}.`,
      { hypothesis: { title: h.title, mechanism: h.mechanism, validation: h.validation }, benchmark: { id: bench.id, task: bench.task, data: bench.data, metrics: bench.metrics, baselines: bench.baselines } }, 1500);
    if (!d?.applicable) { await engine.store.decide(m.id, m.cycle, 'experimenter', 'not testable on benchmark', `"${h.title}": ${d?.reason ?? 'no reason given'}`); continue; }
    const metric = bench.metrics.some(x => x.id === d.metric) ? d.metric : bench.primary;
    const min = Math.min(1, Math.max(0, Number(d.min) || 0));
    const pr: Prereg = { benchmark: bench.id, metric, min, split: 'test', rule: `${metric} on the held-out test split >= ${min} and above every baseline`, registered_at: now() };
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
  return { benchmark: bench.id, planned };
}

async function writeMethod(engine: Engine, m: Mission, h: Hypothesis, bench: Benchmark, ex: Experiment, history: ComputeRun[]) {
  const attempts = history.filter(r => r.split === 'dev').map(r => ({
    version: r.iteration, status: r.status, measured_on_dev: r.metrics ? { top1: r.metrics.top1, top5: r.metrics.top5, mrr: r.metrics.mrr } : null,
    seconds: r.seconds, error: r.status !== 'ok' ? clip(r.error_tail, 1500) : undefined,
    failure: r.status !== 'ok' ? { ...classifyRun(r), signature: errorSignature(r.error_tail) } : undefined,
  }));
  const learned = await lessons(engine.store, m.id, bench.id, ex.id);
  const last = history.filter(r => r.split === 'dev').at(-1);
  const prev = last ? await code(engine, ex.id, last.iteration) : null;
  const base = history.find(r => r.baselines)?.baselines ?? null;
  const r = await ask<any>(engine.sup, 'engineer', m,
    history.length
      ? `Improve the method. Study every attempt below: its measured development results, or the exact error it raised. If the last version failed, its failure class and the advice say what kind of failure it was: fix that cause first. Avoid every failure listed for other experiments on this benchmark. If it ran, change ONE idea that should raise ${prereg(ex)?.metric ?? bench.primary}, and say why. Never print or invent results: the evaluator measures them.
Return {"analysis": string, "change": string, "code": string} where code is the complete new Python module.`
      : `Write the first version of a method that tests the hypothesis on this benchmark. Start with the simplest faithful implementation of the hypothesis.
Return {"notes": string, "code": string} where code is the complete Python module.`,
    { hypothesis: { title: h.title, mechanism: h.mechanism }, interface: bench.interface, task: bench.task, preregistered: prereg(ex), baselines_on_dev: base, attempts, failures_in_other_experiments_on_this_benchmark: learned, last_version_code: prev }, 3500);
  return { code: extractCode(r), notes: String(r?.change ?? r?.notes ?? '').slice(0, 300), analysis: String(r?.analysis ?? '').slice(0, 600) };
}

/** Ready and running compute experiments, with the newest version of their code, for the runner. When the newest
 *  version has already run (the loop stopped), the runner goes straight to the held-out test with best_iteration. */
export async function computeQueue(engine: Engine) {
  const list = await engine.store.list<Experiment>('experiments', "kind='compute' AND status IN ('ready','running')");
  const out = [];
  for (const ex of list) {
    const pr = prereg(ex); if (!pr || !BENCHMARKS[pr.benchmark]) continue;
    const versions = (await engine.store.list<any>('artifacts', "kind='method' AND name LIKE ?", [`${ex.id}-v%.py`]))
      .map(a => ({ v: Number(/-v(\d+)\.py$/.exec(a.name)?.[1] ?? 0), content: String(a.content) })).sort((x, y) => x.v - y.v);
    const latest = versions.at(-1); if (!latest) continue;
    const done = await runs(engine, ex.id);
    const h = await engine.store.get<Hypothesis>('hypotheses', ex.hypothesis_id);
    if (ex.status === 'ready') await engine.store.update('experiments', ex.id, { status: 'running', updated_at: now() });
    const b = best(done, pr.metric);
    out.push({
      id: ex.id, benchmark: pr.benchmark, preregistered: pr, hypothesis: h?.title ?? '', max_iterations: MAX_ITERATIONS,
      iteration: latest.v, code: latest.content, code_sha256: await sha256(latest.content),
      already_ran: done.some(r => r.split === 'dev' && r.iteration === latest.v),
      best_iteration: b?.iteration ?? null, best_code: b ? versions.find(x => x.v === b.iteration)?.content ?? null : null,
    });
  }
  return out;
}

function best(rs: ComputeRun[], metric: Prereg['metric']) {
  return rs.filter(r => r.split === 'dev' && r.status === 'ok' && r.metrics).sort((a, b) => (b.metrics![metric] - a.metrics![metric]) || (a.iteration - b.iteration))[0] ?? null;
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
  const all = await runs(engine, ex.id); const dev = all.filter(r => r.split === 'dev');
  const okRuns = dev.filter(r => r.status === 'ok' && r.metrics);
  const top = best(all, pr.metric);
  await engine.store.decide(m.id, m.cycle, 'compute_lab', `ran version ${p.iteration} (${p.status})`,
    p.status === 'ok' && p.metrics ? `${pr.metric} on development split ${p.metrics[pr.metric].toFixed(3)} (measured, ${p.seconds ?? '?'} s)` : `failed: ${clip(p.error_tail, 300)}`);
  // Stop rules (fixed in code): the iteration budget, or PLATEAU working versions in a row with no gain.
  let stop: string | null = null;
  if (p.iteration >= MAX_ITERATIONS) stop = `reached ${MAX_ITERATIONS} versions`;
  else if (okRuns.length > PLATEAU) {
    const recent = okRuns.slice(-PLATEAU), before = okRuns.slice(0, -PLATEAU);
    const prior = Math.max(...before.map(r => r.metrics![pr.metric]));
    if (Math.max(...recent.map(r => r.metrics![pr.metric])) < prior + MIN_GAIN) stop = `no gain of ${MIN_GAIN} in the last ${PLATEAU} working versions`;
  }
  if (stop) return { done: true, reason: stop, best_iteration: top?.iteration ?? null };
  const h = (await engine.store.get<Hypothesis>('hypotheses', ex.hypothesis_id))!;
  const next = await writeMethod(engine, m, h, BENCHMARKS[pr.benchmark], ex, all);
  if (!next.code.includes('def embed')) return { done: true, reason: 'the engineer did not return a module with embed()', best_iteration: top?.iteration ?? null };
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
  const value = p.metrics[pr.metric];
  const baseVals = Object.entries(p.baselines ?? {}).map(([k, v]) => [k, v[pr.metric]] as const);
  const beats = baseVals.every(([, v]) => value > v);
  const passed = value >= pr.min && beats;
  const ci = p.metrics.ci95?.[pr.metric];
  const fmt = (x: number) => (x * 100).toFixed(1) + '%';
  const result = `MEASURED on ${p.metrics.queries ?? '?'} held-out photos of ${p.metrics.gallery ?? '?'} cats (${pr.benchmark}, version ${p.iteration}): ${pr.metric} ${fmt(value)}${ci ? ` (95% CI ${fmt(ci[0])} to ${fmt(ci[1])})` : ''}; top-5 ${fmt(p.metrics.top5)}; chance ${fmt(p.metrics.chance_top1 ?? 0)}. `
    + `Baselines: ${baseVals.map(([k, v]) => `${k} ${fmt(v)}`).join(', ') || 'none'}. Pre-registered: ${pr.rule}. ${passed ? 'Passed.' : value < pr.min ? 'Failed: below the pass mark.' : 'Failed: did not beat every baseline.'}`;
  await engine.store.update('experiments', ex.id, { status: passed ? 'passed' : 'failed', result, metric_value: value, updated_at: now() });
  if (h) {
    await engine.store.patchHypothesis(h.id, { status: passed ? 'validated' : 'failed', status_reason: result });
    for (const [id, patch] of backprop(h.id, passed ? 1 : 0, await engine.store.hypotheses(m.id))) await engine.store.patchHypothesis(id, patch);
  }
  const src = await engine.store.addSource({ mission_id: m.id, url: p.run_url ?? `compute:${ex.id}`, title: `Compute run ${ex.id} v${p.iteration}`, kind: 'experiment', content_hash: p.code_sha256, excerpt: result.slice(0, 300) });
  await engine.store.addClaim({ mission_id: m.id, text: `${ar ? 'نتيجة مقيسة' : 'Measured result'}: "${h?.title ?? ex.id}": ${result}`, status: 'measured', capability: null, effect: null, quote: null, source_ids: [src.id], verify_url: p.run_url ?? null });
  await engine.store.addArtifact({ mission_id: m.id, hypothesis_id: ex.hypothesis_id, kind: 'evidence', name: `${ex.id}-evidence.json`, content: JSON.stringify({ preregistered: pr, final: p, development: (await runs(engine, ex.id)).filter(r => r.split === 'dev').map(r => ({ iteration: r.iteration, status: r.status, metrics: r.metrics, seconds: r.seconds, code_sha256: r.code_sha256 })) }, null, 1) });
  await engine.store.decide(m.id, m.cycle, 'compute_lab', passed ? 'experiment passed (measured)' : 'experiment failed (measured)', result.slice(0, 900));
  await engine.store.emit(m.id, 'cycle.start');
  return { ok: true, passed, measured: true, value };
}
