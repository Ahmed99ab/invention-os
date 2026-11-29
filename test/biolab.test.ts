import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { registerBenchmarks, benchmarkFor } from '../src/compute/benchmarks.js';
import { noteToolUse, pythonImports, registerTools, tools } from '../src/compute/tools.js';
import { EVIDENCE_CLASSES } from '../src/compute/outputs.js';
import { plugins } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const registry = () => JSON.parse(readFileSync(new URL('lab/tools/registry.json', root), 'utf8')).tools;

test('biology lab: the skin fibrosis plug-in serves a skin-regeneration mission and no unrelated one', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  await registerBenchmarks(store, plugins());
  const seed = JSON.parse(readFileSync(new URL('missions/skin-regeneration.json', root), 'utf8')).mission;
  assert.equal((await benchmarkFor(store, seed))?.id, 'skin-fibrosis-fib-v1');
  assert.equal((await benchmarkFor(store, { title: 'Shortest delivery round trip', problem: 'visit every stop once' }))?.id, 'tsp-euc2d-v1');
  assert.equal((await benchmarkFor(store, { title: 'Lost cat photo matching', problem: 'match lost and found cat photos' }))?.id, 'cat-reid-v1');
  const b = (await benchmarkFor(store, seed))!;
  assert.ok(b.baselines.includes('library_size'), 'a technical negative control is among the baselines');
  assert.ok(b.limitations.some(l => /no clinical validation/i.test(l)), 'the plug-in says it is computational only');
});

test('tool registry: availability comes from the sandbox check, use comes only from measured results', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const r = await registerTools(store, [...registry(), { id: 'Bad Id!' }], { scanpy: true, decoupler: true, celloracle: false });
  assert.equal(r.registered, registry().length, 'malformed entries are dropped');
  let t = await tools(store);
  assert.equal(t.find(x => x.id === 'scanpy')!.available_in_sandbox, true);
  assert.equal(t.find(x => x.id === 'celloracle')!.available_in_sandbox, false);
  assert.equal(t.find(x => x.id === 'physicell')!.available_in_sandbox, null, 'not a Python import: not claimed either way');
  assert.equal(t.find(x => x.id === 'esmfold')!.status, 'candidate');

  assert.deepEqual(pythonImports('import numpy as np\nimport scanpy as sc, anndata\nfrom decoupler.mt import ulm\n  # import torch\nx = "import os"').sort(), ['anndata', 'decoupler', 'numpy', 'scanpy']);
  const used = await noteToolUse(store, 'import numpy as np\nimport decoupler as dc\ndef score(a):\n    return np.zeros(a.n_obs)\n',
    { experiment: 'cex_1', benchmark: 'skin-fibrosis-fib-v1', metric: 'auroc', value: 0.81, best_baseline: 0.73, better: 'higher', passed: true, run_url: 'u' });
  assert.deepEqual(used, ['decoupler']);
  t = await tools(store);
  const d = t.find(x => x.id === 'decoupler')!;
  assert.equal(d.status, 'measured'); assert.equal(d.uses!.length, 1); assert.equal(d.uses![0].best_baseline, 0.73);
  assert.equal(t.find(x => x.id === 'scanpy')!.uses!.length, 0, 'a tool the method did not import gets no credit');
  // Re-registering from the repository keeps the recorded evidence.
  await registerTools(store, registry(), {});
  assert.equal((await tools(store)).find(x => x.id === 'decoupler')!.uses!.length, 1);
  assert.equal((await tools(store)).find(x => x.id === 'scanpy')!.available_in_sandbox, true, 'the last sandbox check is kept until the next one');
});

test('evidence classes: published, computational, simulated and unverified are separate, and computation is not clinical validation', () => {
  assert.deepEqual(Object.keys(EVIDENCE_CLASSES).sort(), ['computational_result', 'published_evidence', 'simulated_result', 'unverified_hypothesis']);
  assert.match(EVIDENCE_CLASSES.computational_result, /not an experimental or clinical validation/);
  assert.match(EVIDENCE_CLASSES.simulated_result, /not by measuring the real world/);
});

// ---- Engine-designed studies on public data ------------------------------------------------------------------
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { scripted } from '../src/models/provider.js';
import { benchmarks, templateFor } from '../src/compute/benchmarks.js';
import { computeQueue, notebook, planCompute } from '../src/compute/compute.js';
import { ledger, studies, studyPrepared, validStudy, type Catalogue } from '../src/compute/studies.js';
import { fakeTools } from './fixtures.js';

const gsm = (base: number, n: number) => Array.from({ length: n }, (_, i) => ({ accession: `GSM${base + i}`, title: i < n / 2 ? `keloid_${i}` : `normal_${i}` }));
const SERIES: Record<string, any> = {
  '1': { accession: 'GSE100001', title: 'Single-cell RNA-seq of keloid and normal scar dermis', summary: '10x Genomics', n_samples: 6, samples: gsm(5000, 6), suppfile: 'TAR', pubmedids: ['111'] },
  '2': { accession: 'GSE100002', title: 'scRNA-seq of systemic sclerosis skin', summary: 'single-cell', n_samples: 8, samples: gsm(6000, 8), suppfile: 'MTX, TSV', pubmedids: ['222'] },
  '3': { accession: 'GSE100003', title: 'Bulk RNA-seq of keloid', summary: 'bulk tissue', n_samples: 10, samples: gsm(7000, 10), suppfile: 'TXT', pubmedids: ['333'] },
  '4': { accession: 'GSE100004', title: 'Single-cell atlas, same paper as GSE100001', summary: 'scRNA', n_samples: 6, samples: gsm(8000, 6), suppfile: 'TAR', pubmedids: ['111'] },
};
const geo = async (path: string) => path.startsWith('esearch') ? { esearchresult: { idlist: Object.keys(SERIES) } } : { result: { uids: Object.keys(SERIES), ...SERIES } };
const design = (over: any = {}) => ({ possible: true, question: 'Does a TGF-beta programme mark fibrotic fibroblasts?', area: 'skin', cell_type: 'fibroblast', assumptions: 'keloid_* titles are keloids',
  dev: { gse: 'GSE100001', case: ['GSM5000', 'GSM5001', 'GSM5002'], control: ['GSM5003', 'GSM5004', 'GSM5005'], case_label: 'keloid', control_label: 'normal scar' },
  test: { gse: 'GSE100002', case: ['GSM6000', 'GSM6001', 'GSM6002'], control: ['GSM6004', 'GSM6005', 'GSM6006'], case_label: 'SSc', control_label: 'healthy' }, ...over });

test('biology lab: a study design is checked in code (independence, sample counts, sample ownership, single-cell data)', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  await registerBenchmarks(store, plugins());
  const tpl = (await benchmarks(store))['scrna-study-v1'];
  assert.ok(tpl.study_template && tpl.areas!.includes('skin') && tpl.cell_types!.includes('fibroblast'));
  const { geoSearch } = await import('../src/compute/studies.js');
  const cat: Catalogue = { searched: [], series: Object.fromEntries((await geoSearch(geo, 'keloid')).map(s => [s.accession, s])) };
  assert.equal(cat.series.GSE100003.single_cell, false);
  const ctx = { mission_id: 'mis', hypothesis_id: 'hyp' };
  const ok = await validStudy(design(), cat, tpl, ctx);
  assert.equal(typeof ok, 'object'); assert.match((ok as any).id, /^skin-study-[0-9a-f]{8}$/);
  assert.equal((await validStudy(design(), cat, tpl, ctx) as any).id, (ok as any).id, 'the same design gets the same id');
  const refused = async (o: any) => validStudy(design(o), cat, tpl, ctx) as Promise<string>;
  assert.match(await refused({ test: { ...design().dev } }), /different series/);
  assert.match(await refused({ test: { ...design().test, gse: 'GSE100004', case: ['GSM8000', 'GSM8001', 'GSM8002'], control: ['GSM8003', 'GSM8004', 'GSM8005'] } }), /same publication/);
  assert.match(await refused({ dev: { ...design().dev, control: ['GSM5003', 'GSM5004'] } }), /2 control samples/);
  assert.match(await refused({ dev: { ...design().dev, case: ['GSM5000', 'GSM5001', 'GSM9999'] } }), /not samples of GSE100001/);
  assert.match(await refused({ dev: { ...design().dev, gse: 'GSE100003' } }), /single-cell/);
  assert.match(await refused({ dev: { ...design().dev, gse: 'GSE424242' } }), /not found by the engine's own GEO search/);
  assert.match(await refused({ cell_type: 'neuron' }), /cell type/);
  cat.series.GSE100002 = { ...cat.series.GSE100002, suppfile: 'H5SEURAT, RDATA' };
  assert.match(await refused({}), /no per-sample 10x files/, 'a Seurat object is not read');
});

test('biology lab: the engine discovers data, designs a study, plans on it, and frees the hypothesis when the data cannot be built', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  await registerBenchmarks(store, plugins());
  const asked: string[] = [];
  const brain = scripted((_s, user) => {
    const role = /TASK \[(\w+)\]/.exec(user)?.[1]; asked.push(role ?? '?');
    if (role === 'experimenter' && /Which benchmark/.test(user)) return JSON.stringify({ benchmark: 'new_study', reason: 'needs fibroblasts from another fibrosis' });
    if (role === 'experimenter' && /GEO search terms/.test(user)) return JSON.stringify({ terms: ['keloid fibroblast single cell'] });
    if (role === 'experimenter' && /Design a computational study/.test(user)) return JSON.stringify(design());
    if (role === 'experimenter') return JSON.stringify({ applicable: true, reason: 'scoreable', plan: 'TGF-beta footprint score', control: 'library size', metric: 'auroc', threshold: 0.75, rationale: 'useful separation' });
    if (role === 'engineer') { assert.match(user, /lab_notebook/); return JSON.stringify({ notes: 'v1', code: 'import numpy as np\ndef score(adata):\n    return np.zeros(adata.n_obs)\n' }); }
    throw new Error(`unexpected ${role}`);
  });
  const engine = new Engine(store, new Supervisor(store, { default: brain }), fakeTools(), { cycleIntervalMs: 0 });
  const m = await loadSeed(store, JSON.parse(readFileSync(new URL('missions/skin-regeneration.json', root), 'utf8')));
  assert.equal((await templateFor(store, m))?.id, 'scrna-study-v1');
  await store.addHypothesis({ id: 'hyp_tgfb', mission_id: m.id, parent_ids: [], title: 'A TGF-beta/YAP programme marks fibroblasts of fibrotic skin', mechanism: 'TGF-beta and YAP/TAZ drive a myofibroblast state', origin: 'test', cross_domain: null, required_capabilities: [], implementation: [], validation: { metric: 'auroc', method: 'score', successThreshold: '0.75', environment: 'compute' }, niche: 'bio', signature: 's', status: 'feasible', status_reason: null, proof: [], scores: { composite: 0.7 }, generation: 0, visits: 0, value_sum: 0, created_cycle: 1, updated_at: '' } as any);

  const plan: any = await planCompute(engine, m, 1, geo);
  assert.equal(plan.planned.length, 1);
  const sid = plan.benchmarks[0]; assert.match(sid, /^skin-study-/);
  const [job]: any[] = await computeQueue(engine);
  assert.equal(job.benchmark, sid); assert.equal(job.plugin, 'scrna-study-v1');
  assert.deepEqual(job.study.dev.case, ['GSM5000', 'GSM5001', 'GSM5002']); assert.equal(job.study.test.gse, 'GSE100002');
  assert.ok(!JSON.stringify(job).includes('keloid_0'), 'the runner gets accessions, not the descriptions the labels came from');

  let led: any = await ledger(engine, m.id);
  assert.equal(led.studies[0].status, 'designed');
  assert.ok(led.unexplored_data.some((s: any) => s.accession === 'GSE100004'), 'public data not yet used is listed as an opportunity');
  assert.equal(led.hypotheses[0].evidence_class, 'unverified_hypothesis', 'planned is not tested');

  await studyPrepared(engine, sid, { ok: false, error: 'GSE100002 GSM6000: only 12 fibroblast cells pass the rule' });
  assert.equal((await studies(engine))[sid].status, 'unusable');
  assert.equal((await benchmarks(store))[sid], undefined, 'an unusable study is no longer a benchmark');
  const ex = (await store.experiments(m.id)).find(e => e.kind === 'compute')!;
  assert.equal(ex.status, 'cancelled'); assert.match(ex.result!, /^NOT RUN/);
  assert.equal((await store.get<any>('hypotheses', 'hyp_tgfb')).status, 'feasible', 'the hypothesis can get another study');
  assert.equal((await computeQueue(engine)).length, 0);
});

test('lab notebook: a new method sees earlier experiments and the best measured method of the same benchmark family', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  await registerBenchmarks(store, plugins());
  const engine = new Engine(store, new Supervisor(store, { default: scripted(() => '{}') }), fakeTools(), { cycleIntervalMs: 0 });
  const m = await loadSeed(store, JSON.parse(readFileSync(new URL('missions/skin-regeneration.json', root), 'utf8')));
  const b = (await benchmarks(store))['skin-fibrosis-fib-v1'];
  const pr = (v: number) => JSON.stringify({ benchmark: b.id, metric: 'auroc', threshold: v, better: 'higher', split: 'test', rule: `auroc >= ${v}`, registered_at: '' });
  const mk = async (id: string, status: any, value: number) => {
    await store.addHypothesis({ id: `h_${id}`, mission_id: m.id, parent_ids: [], title: `hyp ${id}`, mechanism: '', origin: 't', cross_domain: null, required_capabilities: [], implementation: [], validation: {} as any, niche: 'n', signature: id, status: 'validated', status_reason: null, proof: [], scores: {}, generation: 0, visits: 0, value_sum: 0, created_cycle: 1, updated_at: '' } as any);
    const ex = await store.addExperiment({ hypothesis_id: `h_${id}`, mission_id: m.id, kind: 'compute', plan: '', metric: 'auroc', success_threshold: pr(0.7), environment: '', status, approval_id: null, result: `MEASURED ${value}`, metric_value: value });
    await store.insert('artifacts', { id: `art_${id}`, mission_id: m.id, kind: 'method', name: `${ex.id}-v1.py`, content: `# method ${id}\ndef score(a):\n    return 0\n`, created_at: '' } as any);
    for (const split of ['dev', 'test']) await store.insert('compute_runs', { id: `run_${id}_${split}`, experiment_id: ex.id, mission_id: m.id, iteration: 1, split, status: 'ok', code_sha256: 'x', metrics: { auroc: value }, created_at: '' } as any);
    return ex;
  };
  await mk('a', 'failed', 0.61); await mk('b', 'passed', 0.83);
  const cur = await store.addExperiment({ hypothesis_id: 'h_a', mission_id: m.id, kind: 'compute', plan: '', metric: 'auroc', success_threshold: pr(0.8), environment: '', status: 'running', approval_id: null, result: null, metric_value: null });
  const nb: any = await notebook(engine, m, cur, b);
  assert.equal(nb.earlier_experiments.length, 2);
  assert.deepEqual(nb.earlier_experiments.map((e: any) => e.verdict).sort(), ['failed', 'passed']);
  assert.ok(nb.best_prior_method); assert.match(nb.best_prior_method.code, /method b/, 'the best held-out method is offered');
});

test('engine: due events are shared fairly between missions, so a new mission is not starved by an older backlog', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  for (let i = 0; i < 30; i++) await store.emit('mis_old', 'research');
  await store.emit('mis_new', 'cycle.start');
  const ev = await store.pendingEvents(4);
  assert.equal(ev.length, 4);
  assert.ok(ev.some(e => e.mission_id === 'mis_new'), 'the new mission gets a turn in the first batch');
});

test('scheduler: the alarm comes every 5 minutes while an active mission has research due, else every 15', async () => {
  const { alarmMinutes } = await import('../src/worker/heartbeat.js');
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  assert.equal(await alarmMinutes(store), 15);
  const m = await loadSeed(store, JSON.parse(readFileSync(new URL('missions/skin-regeneration.json', root), 'utf8')));
  await store.emit(m.id, 'cycle.start');
  assert.equal(await alarmMinutes(store), 5);
});

test('research driver: the engine knows when its compute lab has work, without anyone starting a run', async () => {
  const { computeWorkDue } = await import('../src/compute/compute.js');
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  await registerBenchmarks(store, plugins());
  const m = await loadSeed(store, JSON.parse(readFileSync(new URL('missions/skin-regeneration.json', root), 'utf8')));
  assert.equal(await computeWorkDue(store), null, 'no hypotheses yet: nothing to run');
  await store.addHypothesis({ id: 'hyp_x', mission_id: m.id, parent_ids: [], title: 'EN1 lineage marks scar fibroblasts', mechanism: 'm', origin: 't', cross_domain: null, required_capabilities: [], implementation: [], validation: {} as any, niche: 'n', signature: 's', status: 'feasible', status_reason: null, proof: [], scores: {}, generation: 0, visits: 0, value_sum: 0, created_cycle: 1, updated_at: '' } as any);
  assert.match((await computeWorkDue(store))!, /1 untested hypothesis/);
});
