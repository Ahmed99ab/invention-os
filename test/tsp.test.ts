// Acceptance test for domain independence: a fundamentally different problem (shortest round trips, lower is
// better) runs through the same compute core as the cat benchmark, added only as a plug-in in lab/benchmarks/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { scripted } from '../src/models/provider.js';
import { computeFinal, computeIteration, computeQueue, planCompute } from '../src/compute/compute.js';
import { registerBenchmarks, benchmarkFor } from '../src/compute/benchmarks.js';
import { fakeTools as fakeTools, plugins } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const G = (gap: number) => ({ gap_mean: gap, gap_max: gap * 2, optimal_share: 0, seconds_mean: 1, ci95: { gap_mean: [gap - 0.01, gap + 0.01] as [number, number] }, sample: '10 TSPLIB instances of 130 to 280 cities' });

async function setup() {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  await registerBenchmarks(store, plugins());
  let v = 0;
  const brain = scripted((_s, user) => {
    const role = /TASK \[(\w+)\]/.exec(user)?.[1];
    if (role === 'experimenter') return JSON.stringify({ applicable: true, reason: 'tours can be scored', plan: '2-opt local search', control: 'nearest neighbour', metric: 'gap_mean', threshold: 0.05, rationale: 'within 5% of optimal is useful' });
    if (role === 'engineer') { v++; return JSON.stringify({ notes: `v${v}`, code: `def solve(points):\n    return list(range(len(points)))  # v${v}\n` }); }
    throw new Error(`unexpected ${role}`);
  });
  const engine = new Engine(store, new Supervisor(store, { default: brain }), fakeTools(), { cycleIntervalMs: 0 });
  const m = await loadSeed(store, JSON.parse(readFileSync(new URL('missions/delivery-routes.json', root), 'utf8')));
  await store.addHypothesis({ id: 'hyp_2opt', mission_id: m.id, parent_ids: [], title: '2-opt local search gets within 5% of optimal', mechanism: 'remove crossings', origin: 'test', cross_domain: null, required_capabilities: [], implementation: [], validation: { metric: 'gap', method: 'benchmark', successThreshold: '0.05', environment: 'benchmark' }, niche: 'local search', signature: 't', status: 'testing', status_reason: null, proof: [], scores: { composite: 0.7, novelty: 0.3 }, generation: 0, visits: 0, value_sum: 0, created_cycle: 1, updated_at: '' } as any);
  return { store, engine, m };
}

test('domain independence: a routing problem runs through the same core, judged lower-is-better', async () => {
  const { store, engine, m } = await setup();
  assert.equal((await benchmarkFor(store, m))?.id, 'tsp-euc2d-v1');
  assert.equal((await benchmarkFor(store, { title: 'مطابقة صور القطط المفقودة', problem: 'lost cat photos' }))?.id, 'cat-reid-v1', 'the cat mission keeps its own plug-in');
  const plan = await planCompute(engine, m);
  assert.equal(plan.benchmark, 'tsp-euc2d-v1'); assert.equal(plan.planned.length, 1);
  const ex = (await store.experiments(m.id)).find(e => e.kind === 'compute')!;
  assert.match(ex.success_threshold, /"threshold":0.05,"better":"lower"/);
  assert.match(JSON.parse(ex.success_threshold).rule, /<= 0.05 and below every baseline/);

  let [job]: any[] = await computeQueue(engine);
  let r: any = await computeIteration(engine, ex.id, { iteration: 1, status: 'ok', code_sha256: job.code_sha256, metrics: G(0.30), baselines: { nearest_neighbor: G(0.28) }, seconds: 3 });
  assert.equal(r.done, false, 'the entrypoint solve() is accepted');
  r = await computeIteration(engine, ex.id, { iteration: 2, status: 'ok', code_sha256: r.code_sha256, metrics: G(0.06), seconds: 3 });
  r = await computeIteration(engine, ex.id, { iteration: 3, status: 'ok', code_sha256: r.code_sha256, metrics: G(0.04), seconds: 3 });
  [job] = await computeQueue(engine);
  assert.equal(job.best_iteration, 3, 'best means the LOWEST gap');
  const { sha256 } = await import('../src/util.js');
  const fin: any = await computeFinal(engine, ex.id, { iteration: 3, status: 'ok', code_sha256: await sha256(job.best_code), metrics: G(0.045), baselines: { nearest_neighbor: G(0.21) } });
  assert.equal(fin.passed, true, JSON.stringify(fin));
  const done = (await store.experiments(m.id)).find(e => e.id === ex.id)!;
  assert.match(done.result!, /^MEASURED on the held-out test split: 10 TSPLIB instances/);
  assert.match(done.result!, /gap_mean 4\.5%/);
});

test('domain independence: above the pass mark, or worse than the baseline, fails', async () => {
  for (const [gap, base] of [[0.06, 0.21], [0.04, 0.03]] as const) {
    const { store, engine, m } = await setup(); await planCompute(engine, m);
    const [job]: any[] = await computeQueue(engine);
    await computeIteration(engine, job.id, { iteration: 1, status: 'ok', code_sha256: job.code_sha256, metrics: G(gap), seconds: 3 });
    const f: any = await computeFinal(engine, job.id, { iteration: 1, status: 'ok', code_sha256: job.code_sha256, metrics: G(gap), baselines: { nearest_neighbor: G(base) } });
    assert.equal(f.passed, false, `gap ${gap} vs baseline ${base}`);
    assert.match((await store.experiments(m.id)).find(e => e.id === job.id)!.result!, gap > 0.05 ? /did not reach the pass mark/ : /did not beat every baseline/);
  }
});
