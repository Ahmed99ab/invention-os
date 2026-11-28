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
  };
}

export async function benchmarks(store: Store): Promise<Record<string, Benchmark>> {
  try { return JSON.parse((await store.getSystem(KEY)) ?? '{}'); } catch { return {}; }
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
  const text = `${m.title} ${m.problem}`;
  let best: Benchmark | null = null, hits = 0;
  for (const b of Object.values(await benchmarks(store))) {
    const n = (text.match(new RegExp(b.match, 'gi')) ?? []).length;
    if (n > hits) { best = b; hits = n; }
  }
  return best;
}
