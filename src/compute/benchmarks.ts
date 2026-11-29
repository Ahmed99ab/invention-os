// Benchmark registry for the compute lab. Benchmarks are plug-ins (lab/benchmarks/<id>/benchmark.json, with their
// own data preparation, sandbox shim, trusted evaluator and baselines). The compute runner registers every plug-in
// it carries at the start of each run, so adding a problem to the lab needs no change to the engine. A benchmark
// fixes the data, the split, the metrics (and which direction is better) and the interface a method must implement.
import type { Store } from '../store/store.js';
import type { Mission } from '../types.js';

export interface MetricDef { id: string; meaning: string; better: 'higher' | 'lower'; format?: 'percent' | 'number' }
export interface Benchmark {
  id: string;
  title: string;
  match: string;                 // regular expression (case-insensitive) on the mission's title and problem
  task: string;
  data: string;
  metrics: MetricDef[];
  primary: string;
  entrypoint: string;            // the function a method module must define
  interface: string;
  baselines: string[];
  limitations: string[];
  registered_at?: string;
  /** A template plug-in (no data of its own): the engine designs studies on it (src/compute/studies.ts). */
  study_template?: boolean;
  areas?: string[];
  cell_types?: string[];
  /** Set on a study's benchmark: the template plug-in whose code (prepare, stage, evaluate, baselines) runs it. */
  template?: string;
}

const KEY = 'compute:benchmarks';
const s = (v: unknown, n: number) => String(v ?? '').slice(0, n);

/** Validates a plug-in manifest; returns the clean benchmark or the reason it was refused. */
export function validBenchmark(b: any): Benchmark | string {
  if (!b || typeof b !== 'object') return 'not an object';
  if (!/^[a-z0-9][a-z0-9-]{1,60}$/.test(String(b.id ?? ''))) return `bad id ${b.id}`;
  try { new RegExp(String(b.match), 'i'); } catch { return `${b.id}: match is not a regular expression`; }
  const metrics: MetricDef[] = (Array.isArray(b.metrics) ? b.metrics : []).slice(0, 12).map((m: any) => ({ id: s(m.id, 40), meaning: s(m.meaning, 300), better: m.better === 'lower' ? 'lower' : 'higher', format: m.format === 'number' ? 'number' : 'percent' }));
  if (!metrics.length || metrics.some(m => !/^[a-z0-9_]+$/.test(m.id))) return `${b.id}: metrics missing or badly named`;
  if (!metrics.some(m => m.id === b.primary)) return `${b.id}: primary metric ${b.primary} is not among the metrics`;
  if (!/^[A-Za-z_]\w{0,40}$/.test(String(b.entrypoint ?? ''))) return `${b.id}: bad entrypoint`;
  return {
    id: b.id, title: s(b.title, 200), match: s(b.match, 400), task: s(b.task, 2000), data: s(b.data, 2000), metrics, primary: b.primary,
    entrypoint: b.entrypoint, interface: s(b.interface, 4000), baselines: (Array.isArray(b.baselines) ? b.baselines : []).slice(0, 8).map((x: unknown) => s(x, 60)),
    limitations: (Array.isArray(b.limitations) ? b.limitations : []).slice(0, 10).map((x: unknown) => s(x, 400)),
    ...(b.study_template === true ? {
      study_template: true,
      areas: (Array.isArray(b.areas) ? b.areas : []).filter((x: unknown) => /^[a-z_]{2,30}$/.test(String(x))).slice(0, 30),
      cell_types: (Array.isArray(b.cell_types) ? b.cell_types : []).filter((x: unknown) => /^[a-z_]{2,30}$/.test(String(x))).slice(0, 30),
    } : {}),
  };
}

/** The registered plug-ins plus one benchmark per usable engine-designed study whose template is registered. */
export async function benchmarks(store: Store): Promise<Record<string, Benchmark>> {
  let reg: Record<string, Benchmark> = {}, studies: Record<string, any> = {};
  try { reg = JSON.parse((await store.getSystem(KEY)) ?? '{}'); } catch { /* empty */ }
  try { studies = JSON.parse((await store.getSystem(STUDIES_KEY)) ?? '{}'); } catch { /* empty */ }
  for (const st of Object.values(studies)) {
    const tpl = reg[st.template];
    if (tpl?.study_template && st.status !== 'unusable') reg[st.id] = studyBenchmark(tpl, st);
  }
  return reg;
}
export const STUDIES_KEY = 'compute:studies';

/** A study's benchmark: the template's metrics, interface and baselines, with the study's own cohorts. Never matched
 *  by mission text (only the study's own mission plans on it). */
export function studyBenchmark(tpl: Benchmark, st: any): Benchmark {
  const c = (x: any) => `${x.gse} (${String(x.title ?? '').slice(0, 160)}): ${x.case.length} ${x.case_label} vs ${x.control.length} ${x.control_label} samples`;
  return {
    ...tpl, id: st.id, template: tpl.id, study_template: undefined, areas: undefined, cell_types: undefined, match: '(?!)',
    title: `Study ${st.id}: ${String(st.question ?? '').slice(0, 160)}`,
    task: `${tpl.task}\nThis study: ${st.cell_type} cells. Question: ${String(st.question ?? '').slice(0, 400)}`,
    data: `${tpl.data}\nDevelopment cohort: ${c(st.dev)}. Held-out test cohort: ${c(st.test)}.`,
    limitations: [...tpl.limitations, ...(st.assumptions ? [`Design assumptions: ${String(st.assumptions).slice(0, 300)}`] : [])],
  };
}

/** Replaces the registry with the plug-ins the runner carries (a plug-in removed from the repository disappears). */
export async function registerBenchmarks(store: Store, list: unknown[]) {
  const ok: Record<string, Benchmark> = {}, refused: string[] = [];
  for (const raw of (Array.isArray(list) ? list : []).slice(0, 50)) {
    const b = validBenchmark(raw);
    if (typeof b === 'string') refused.push(b); else ok[b.id] = { ...b, registered_at: new Date().toISOString() };
  }
  if (Object.keys(ok).length) await store.setSystem(KEY, JSON.stringify(ok));
  return { registered: Object.keys(ok), refused };
}

export const metricDef = (b: Benchmark, id: string): MetricDef => b.metrics.find(m => m.id === id) ?? { id, meaning: id, better: 'higher' };
/** True when a is better than b on this metric. */
export const better = (d: MetricDef, a: number, b: number) => d.better === 'lower' ? a < b : a > b;

/** The benchmark that serves a mission: the one whose pattern matches its title and problem most often. */
export async function benchmarkFor(store: Store, m: Pick<Mission, 'title' | 'problem'>): Promise<Benchmark | null> {
  return bestMatch(store, m, b => !b.study_template && !b.template);
}
/** The study template a mission can design its own studies on (for example scrna-study-v1 for biology missions). */
export async function templateFor(store: Store, m: Pick<Mission, 'title' | 'problem'>): Promise<Benchmark | null> {
  return bestMatch(store, m, b => !!b.study_template);
}
async function bestMatch(store: Store, m: Pick<Mission, 'title' | 'problem'>, keep: (b: Benchmark) => boolean) {
  const text = `${m.title} ${m.problem}`;
  let best: Benchmark | null = null, hits = 0;
  for (const b of Object.values(await benchmarks(store))) {
    if (!keep(b)) continue;
    const n = (text.match(new RegExp(b.match, 'gi')) ?? []).length;
    if (n > hits) { best = b; hits = n; }
  }
  return best;
}
