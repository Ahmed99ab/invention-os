import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { scripted } from '../src/models/provider.js';
import { computeFinal, computeIteration, computeQueue, planCompute, MAX_ITERATIONS } from '../src/compute/compute.js';
import { outputs } from '../src/compute/outputs.js';
import { sha256 } from '../src/util.js';
import { fakeTools } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const seed = () => JSON.parse(readFileSync(new URL('missions/najda-lost-cat-matching.json', root), 'utf8'));
const M = (top1: number) => ({ top1, top5: Math.min(1, top1 + 0.2), mrr: top1 + 0.05, queries: 900, gallery: 150, chance_top1: 1 / 150, ci95: { top1: [top1 - 0.03, top1 + 0.03] as [number, number] } });

async function setup() {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  let version = 0; const seen: string[] = [];
  const brain = scripted((_s, user) => {
    const role = /TASK \[(\w+)\]/.exec(user)?.[1];
    seen.push(role ?? '?');
    if (role === 'experimenter') return JSON.stringify({ applicable: true, reason: 'embeddings can be scored', plan: 'embed photos and match', control: 'colour histogram', metric: 'top1', min: 0.5, rationale: 'half of found cats matched first try is useful' });
    if (role === 'engineer') { version++; return JSON.stringify({ notes: `v${version}`, analysis: user.includes('NameError') ? 'the last version crashed on a NameError' : 'ran', change: `v${version}`, code: `import numpy as np\n# v${version}\ndef embed(images):\n    return np.zeros((len(images), 4))\n` }); }
    throw new Error(`unexpected ${role}`);
  });
  const engine = new Engine(store, new Supervisor(store, { default: brain }), fakeTools(), { cycleIntervalMs: 0 });
  const m = await loadSeed(store, seed());
  const h = { id: 'hyp_dino', mission_id: m.id, parent_ids: [], title: 'DINOv2 embeddings tell individual cats apart', mechanism: 'self-supervised features', origin: 'test', cross_domain: null, required_capabilities: [], implementation: [], validation: { metric: 'top1', method: 'retrieval', successThreshold: '0.5', environment: 'benchmark' }, niche: 'vision', signature: 's', status: 'testing' as const, status_reason: null, proof: [], scores: { composite: 0.66, novelty: 0.4 }, generation: 0, visits: 0, value_sum: 0, created_cycle: 1, updated_at: '' };
  await store.addHypothesis(h as any);
  return { store, engine, m, h, seen };
}

test('compute lab: pre-register, run, learn from a crash, improve, measure on held-out data, judge in code', async () => {
  const { store, engine, m } = await setup();
  const plan = await planCompute(engine, m);
  assert.equal(plan.benchmark, 'cat-reid-v1');
  assert.equal(plan.planned.length, 1);
  const ex = (await store.experiments(m.id)).find(e => e.kind === 'compute')!;
  assert.equal(ex.status, 'ready', 'sandboxed compute needs no approval');
  assert.match(ex.success_threshold, /"min":0.5/);

  let [job] = await computeQueue(engine);
  assert.equal(job.iteration, 1); assert.equal(job.code_sha256, await sha256(job.code));
  // A forged hash is refused: the runner can only report on code the engine wrote.
  assert.equal((await computeIteration(engine, ex.id, { iteration: 1, status: 'ok', code_sha256: 'forged', metrics: M(0.9) }) as any).status, 409);

  // v1 crashes; the engineer sees the error and writes v2.
  let r: any = await computeIteration(engine, ex.id, { iteration: 1, status: 'error', code_sha256: job.code_sha256, error_tail: "NameError: name 'torch' is not defined", seconds: 2 });
  assert.equal(r.done, false); assert.equal(r.iteration, 2);
  r = await computeIteration(engine, ex.id, { iteration: 2, status: 'ok', code_sha256: r.code_sha256, metrics: M(0.40), baselines: { color_histogram: M(0.08) }, seconds: 60 });
  r = await computeIteration(engine, ex.id, { iteration: 3, status: 'ok', code_sha256: r.code_sha256, metrics: M(0.55), seconds: 61 });
  assert.equal(r.done, false);
  const decisions = await store.list<any>('decisions', "agent='engineer'");
  assert.ok(decisions.some(d => /NameError/.test(d.rationale)), 'the crash was studied');

  // Plateau: three working versions without a gain stop the loop.
  for (const [i, v] of [[4, 0.551], [5, 0.552], [6, 0.553]] as const) {
    if (r.done) break;
    r = await computeIteration(engine, ex.id, { iteration: i, status: 'ok', code_sha256: r.code_sha256, metrics: M(v), seconds: 60 });
  }
  assert.equal(r.done, true); assert.ok(r.iteration === undefined);
  [job] = await computeQueue(engine);
  assert.equal(job.best_iteration, 6); assert.ok(job.already_ran);

  // Final: measured on the test split; passes only above the pass mark AND every baseline.
  const best = job.best_code!;
  const f: any = await computeFinal(engine, ex.id, { iteration: 6, status: 'ok', code_sha256: await sha256(best), metrics: M(0.52), baselines: { color_histogram: M(0.07) }, run_url: 'https://github.com/x/actions/runs/1', data_sha256: 'abc' });
  assert.equal(f.passed, true); assert.equal(f.measured, true);
  const done = (await store.experiments(m.id)).find(e => e.id === ex.id)!;
  assert.equal(done.status, 'passed'); assert.match(done.result!, /^MEASURED/);
  assert.equal((await store.get<any>('hypotheses', 'hyp_dino')).status, 'validated');
  const claim = (await store.claims(m.id)).find(c => c.status === 'measured')!;
  assert.ok(claim, 'a measured claim, never a "verified" one');

  const o = await outputs(store, m.id);
  assert.equal(o.counts.executed_experiments, 1);
  assert.equal(o.counts.validated_findings, 1);
  assert.equal(o.counts.working_prototypes, 1);
  assert.equal(o.counts.validated_inventions, 0, 'needs owner review');
  assert.ok(o.existing_knowledge.every((k: any) => !/MEASURED/.test(k.text)), 'measured results are not existing knowledge');
  assert.ok(MAX_ITERATIONS >= 6);
});

test('compute lab: below the pass mark fails as a measured refutation; never running is an implementation failure', async () => {
  const a = await setup(); await planCompute(a.engine, a.m);
  let [job] = await computeQueue(a.engine);
  const ex1 = job.id;
  await computeIteration(a.engine, ex1, { iteration: 1, status: 'ok', code_sha256: job.code_sha256, metrics: M(0.2), seconds: 5 });
  const f: any = await computeFinal(a.engine, ex1, { iteration: 1, status: 'ok', code_sha256: job.code_sha256, metrics: M(0.21), baselines: { color_histogram: M(0.07) } });
  assert.equal(f.passed, false);
  const o = await outputs(a.store, a.m.id);
  assert.equal(o.failed_hypotheses[0].how, 'refuted by a measured experiment');
  assert.equal(o.counts.validated_findings, 0);

  const b = await setup(); await planCompute(b.engine, b.m);
  [job] = await computeQueue(b.engine);
  const g: any = await computeFinal(b.engine, job.id, { iteration: 1, status: 'error', code_sha256: job.code_sha256, error_tail: 'boom', reason: 'every version crashed' });
  assert.equal(g.measured, false);
  assert.equal((await b.store.get<any>('hypotheses', 'hyp_dino')).status, 'testing', 'an idea that was never measured is not refuted');
  assert.equal((await outputs(b.store, b.m.id)).counts.working_prototypes, 0);
});

test('failure taxonomy: rules classify runs and hypotheses; only measured results refute; lessons carry across experiments', async () => {
  const { classifyRun, classifyHypothesis, errorSignature, failureReport, lessons } = await import('../src/compute/failures.js');
  assert.equal(classifyRun({ status: 'timeout', error_tail: '' }).category, 'resource.timeout');
  assert.equal(classifyRun({ status: 'error', error_tail: "Traceback...\nModuleNotFoundError: No module named 'timm'" }).category, 'implementation.dependency');
  assert.equal(classifyRun({ status: 'error', error_tail: 'ValueError: embed() must return shape (n_images, dim); got (3,)' }).category, 'implementation.interface');
  assert.equal(classifyRun({ status: 'error', error_tail: 'Killed' }).category, 'resource.memory');
  assert.equal(classifyRun({ status: 'error', error_tail: "NameError: name 'torch' is not defined" }).category, 'implementation.crash');
  assert.equal(errorSignature("x\nNameError: name 'torch' is not defined at line 12"), "NameError: name '…' is not defined at line N");
  assert.equal(classifyRun({ status: 'error', error_tail: 'x' }).refutes, false, 'a crash never refutes a hypothesis');
  assert.equal(classifyHypothesis({ status: 'rejected', status_reason: 'lost the debate' } as any)!.category, 'reasoning.rejected');

  const { store, engine, m } = await setup();
  await planCompute(engine, m);
  const [job] = await computeQueue(engine);
  let r: any = await computeIteration(engine, job.id, { iteration: 1, status: 'error', code_sha256: job.code_sha256, error_tail: "NameError: name 'torch' is not defined" });
  r = await computeIteration(engine, job.id, { iteration: 2, status: 'error', code_sha256: r.code_sha256, error_tail: "NameError: name 'torch' is not defined" });
  const rep = await failureReport(store, m.id);
  assert.equal(rep.by_category['implementation.crash'], 2);
  assert.equal(rep.repeated[0].times, 2, 'the repeated mistake is recognised');
  assert.equal(rep.refuting, 0);
  assert.equal((await lessons(store, m.id, 'cat-reid-v1', 'other-experiment'))[0].times, 2);
  assert.deepEqual(await lessons(store, m.id, 'cat-reid-v1', job.id), [], 'an experiment does not learn from itself twice');
});
