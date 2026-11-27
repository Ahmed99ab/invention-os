import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runExperiment, calibrate, comparePredictions, optimize, planQueue, specHash, validateSpec, type ExperimentSpec } from '../src/lab/experiment.js';
import { MODELS, registerModel, compliance, simulateDelivery } from '../src/lab/models.js';
import { PLATFORMS } from '../src/lab/platforms.js';
import { P, values } from '../src/lab/params.js';
import { Rng } from '../src/lab/rng.js';
import { ACCEPTANCE } from '../src/lab/acceptance.js';
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { fakeTools, lab } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const strip = (r: any) => JSON.stringify({ ...r, id: 0, created_at: 0, cost: { ...r.cost, compute_ms: 0 } });

// A tiny model whose truth we know: treatment adds `k` to the metric. Lets the tests check the verdict logic.
registerModel({
  id: 'test_linear', title: { ar: 'اختبار', en: 'test' }, needsPlatform: false, method: 'metric = base + k * treated + noise',
  params: () => ({ k: P(0.5, 'unknown', { range: [-1, 1] }), noise: P(0.1, 'estimated', { range: [0.05, 0.15] }) }),
  metrics: { y: { ar: 'ص', en: 'y', better: 'higher' } },
  run: ({ inputs, v, rng }) => ({ events: 1, metrics: { y: 1 + (inputs.treated ? v.k : 0) + rng.normal(0, v.noise) } }),
  validation: ['measure y'], limitations: [],
});
const linear = (over: Partial<ExperimentSpec> = {}): ExperimentSpec => ({
  title: 't', hypothesis: { text: 'treated is higher', metric: 'y', treatment: 'b', control: 'a', direction: 'higher', minEffect: 0.1 },
  model: 'test_linear', arms: [{ name: 'a', inputs: { treated: false } }, { name: 'b', inputs: { treated: true } }], seed: 3, ...over,
});

test('lab: experiments are reproducible from their spec and seed', () => {
  const spec = { ...ACCEPTANCE.human, base: { ...ACCEPTANCE.human.base, population: 300, days: 5 }, sensitivity: { skip: true } };
  const a = runExperiment(spec), b = runExperiment(spec);
  assert.equal(strip(a), strip(b));
  assert.equal(a.spec_hash, specHash(spec));
  const c = runExperiment({ ...spec, seed: 999 });
  assert.notEqual(JSON.stringify(c.arms), JSON.stringify(a.arms), 'a different seed gives different draws');
  // Every report carries the fields the owner asked for, and says it is simulated.
  for (const k of ['hypothesis', 'evidence', 'assumptions', 'unknowns', 'methodology', 'parameters', 'uncertainty', 'limitations', 'verdict', 'recommendations', 'validation', 'cost']) assert.ok(k in a, k);
  assert.equal(a.simulated, true); assert.equal(a.evidence_status, 'simulated');
  assert.equal(a.cost.model_calls, 0); assert.equal(a.cost.usd, 0);
  assert.ok(a.assumptions.every(x => ['verified', 'documented', 'calibrated', 'estimated', 'unknown'].includes(x.status)));
});

test('lab: verdicts follow the pre-registered rule and sensitivity downgrades fragile conclusions', () => {
  // At k=0.5 the effect is clear, but k is unknown in [-1, 1]: at -1 the effect reverses, so the honest verdict is inconclusive.
  const fragile = runExperiment(linear());
  assert.equal(fragile.baseline_verdict, 'supported');
  assert.equal(fragile.verdict, 'inconclusive');
  assert.deepEqual(fragile.depends_on, ['k']);
  assert.ok(fragile.recommendations.some(r => r.includes('Measure k')));
  // Once k is known (an override, e.g. after calibration) the result stands.
  const known = runExperiment(linear({ overrides: { k: 0.5 } }));
  assert.equal(known.verdict, 'supported');
  // An effect smaller than the pre-registered minimum is rejected, not "supported".
  assert.equal(runExperiment(linear({ overrides: { k: 0.02 } })).verdict, 'rejected');
  assert.equal(runExperiment(linear({ overrides: { k: -0.5 } })).verdict, 'rejected');
  assert.match(validateSpec(linear({ hypothesis: { ...linear().hypothesis, metric: 'nope' } }))!, /metric must be one of/);
  assert.match(validateSpec({ ...linear(), model: 'api_workload' })!, /needs a platform/);
});

test('lab: the virtual Telegram platform enforces documented limits and a careful client avoids 429s', () => {
  const tg = PLATFORMS.telegram; const v = values(MODELS.api_workload.params(tg));
  const run = (strategy: string) => simulateDelivery({ inputs: { events: 3000, strategy, concurrency: 30 }, v, rng: new Rng(5), platform: tg }).metrics;
  const naive = run('naive'), queued = run('per_chat_queue');
  assert.equal(naive.delivered + naive.failed, 3000); assert.equal(queued.delivered, 3000);
  assert.ok(naive.http_429 > 1000, `naive workers hit the limit: ${naive.http_429}`);
  assert.ok(queued.http_429 < naive.http_429 / 20, `queue: ${queued.http_429}`);
  // Throughput cannot exceed the documented ~30 messages a second.
  assert.ok(queued.throughput_per_s <= 30.5 && queued.throughput_per_s > 20, String(queued.throughput_per_s));
  // Group messages are held to 20 a minute per group.
  const g = simulateDelivery({ inputs: { events: 400, groups: 2, groupShare: 1, strategy: 'per_chat_queue' }, v, rng: new Rng(5), platform: tg }).metrics;
  assert.ok(g.makespan_s >= (200 / 20 - 1) * 60, `400 messages to 2 groups take at least ~9 minutes: ${g.makespan_s}`);
  assert.equal(tg.rateLimits[0].status, 'documented'); assert.ok(tg.rateLimits.every(l => l.source && l.quote));
});

test('lab: compliance flags forbidden actions and keeps them out of recommendations', () => {
  assert.equal(compliance('telegram', ['unsolicited_dm'])[0].rule, 'no_bot_initiation');
  assert.equal(compliance('x', ['bulk_unsolicited'])[0].rule, 'automation_rules');
  assert.equal(compliance('telegram', ['paid_feature'], 0)[0].rule, 'paid_broadcast');
  assert.equal(compliance('telegram', ['create_fake_accounts'])[0].rule, 'lab_policy');
  assert.equal(compliance('telegram', ['broadcast_to_opted_in']).length, 0);
  const spec = { ...ACCEPTANCE.x, base: { ...ACCEPTANCE.x.base, days: 4, audience: 1500 }, replications: { min: 3, max: 3 }, sensitivity: { skip: true } };
  const r = runExperiment(spec);
  assert.equal(r.compliance[0].arm, 'twenty_a_day');
  assert.ok(r.recommendations[0].startsWith('Do not use "twenty_a_day"'));
  assert.ok(!r.recommendations.some(x => x.includes('"twenty_a_day" has the best')));
  // Proprietary ranking is never presented as known.
  assert.ok(r.assumptions.find(a => a.name === 'discoveryMedian')!.status === 'unknown');
  assert.ok(r.unknowns.some(u => u.startsWith('organicReachFactor')));
});

test('lab: calibration fits real observations, needs consent, and predictions are compared with reality', () => {
  const obs = [{ metric: 'y', value: 1.3, inputs: { treated: true }, source: 'owner test 2026-11', consented: true }];
  const c = calibrate({ model: 'test_linear', param: 'k', observations: obs, grid: 21 });
  assert.equal(c.status, 'calibrated'); assert.ok(Math.abs(c.value - 0.3) <= 0.1, String(c.value));
  assert.throws(() => calibrate({ model: 'test_linear', param: 'k', observations: [{ ...obs[0], consented: false }] }), /consented/);
  const r = runExperiment(linear({ overrides: { k: c.value }, sensitivity: { skip: true } }));
  const cmp = comparePredictions(r, [{ metric: 'y', value: 1.3, source: 'owner test', consented: true }], 'b');
  assert.equal(cmp.length, 1); assert.ok(Math.abs(cmp[0].error) < 0.15);
});

test('lab: optimisation respects constraints and the planner reuses finished specs', () => {
  const o = optimize({ model: 'human_campaign', base: { population: 300, days: 5, topic: 'pets' }, space: { perDay: [1, 4], targeting: ['all', 'interested'] }, objective: 'acts_per_1k_msgs', constraints: [{ metric: 'spam_rate', max: 0.02 }], replications: 2 });
  assert.equal(o.candidates, 4); assert.ok(o.best); assert.ok(o.best!.metrics.spam_rate <= 0.02);
  const s1 = linear(), s2 = linear({ seed: 4 });
  const q = planQueue([{ spec: s1 }, { spec: s2, priorUncertainty: 0.9 }], new Set([specHash(s1)]));
  assert.equal(q[0].spec.seed, 4); assert.equal(q[1].reuse, true);
});

test('lab: the engine queues virtual experiments, and their results never become verified evidence', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const engine = new Engine(store, new Supervisor(store, { default: lab({ labSpec: true }) }), fakeTools(), { cycleIntervalMs: 0 });
  const m = await loadSeed(store, JSON.parse(readFileSync(new URL('missions/telegram-acquisition.json', root), 'utf8')));
  await engine.startCycle(m.id);
  for (let i = 0; i < 30; i++) { const p = await store.pendingEvents(10); if (!p.length || (p.length === 1 && p[0].type === 'cycle.start' && i > 0)) break; await engine.tick(1); }
  const ex = (await store.experiments(m.id)).find(e => e.kind === 'simulation');
  assert.ok(ex, 'a simulation experiment was planned'); assert.equal(ex!.status, 'ready'); assert.equal(ex!.approval_id, null);
  const { claimLab, finishLab } = await import('../src/lab/queue.js');
  const queued = await claimLab(store); assert.equal(queued.length, 1);
  const report = runExperiment(queued[0].spec);
  await assert.rejects(finishLab(store, queued[0].id, { report: { ...report, spec_hash: 'other' } }), /does not match/);
  const done = await finishLab(store, queued[0].id, { report });
  await store.db.run(`UPDATE events SET status='done' WHERE status='pending'`);
  await store.emit(m.id, 'experiment.result', { experiment_id: ex!.id, passed: report.verdict === 'supported', metric_value: report.comparison.diff, result: `${report.verdict}: ${report.verdict_reason}`, source_url: `lab:${done!.id}`, simulated: true });
  await engine.tick(1);
  const claims = await store.claims(m.id);
  const sim = claims.find(c => c.text.includes('Simulation') || c.text.includes('محاكاة'))!;
  assert.ok(sim); assert.equal(sim.status, 'hypothesis');
  const h = await store.get<any>('hypotheses', ex!.hypothesis_id);
  assert.notEqual(h.status, 'validated');
  assert.match((await store.get<any>('experiments', ex!.id)).result, /^SIMULATED: /);
});

test('lab: API routes are owner-only, the ci runner can only pull and report, and observations need consent', async () => {
  const { default: worker } = await import('../src/worker/index.js');
  const { DatabaseSync } = await import('node:sqlite');
  const { scopedToken } = await import('../src/security/auth.js');
  const raw = new DatabaseSync(':memory:'); raw.exec(schema);
  const norm = (p: unknown[]) => p.map(v => (v === undefined ? null : v)) as any[];
  const DB = { prepare: (sql: string) => { let params: unknown[] = []; const st = { bind: (...p: unknown[]) => { params = p; return st; }, all: async () => ({ results: raw.prepare(sql).all(...norm(params)) }), run: async () => { raw.prepare(sql).run(...norm(params)); return {}; } }; return st; } };
  const env: any = { DB, ADMIN_TOKEN: 'secret-token-123' };
  const ci = await scopedToken('secret-token-123', 'ci'), runner = await scopedToken('secret-token-123', 'runner');
  const call = (path: string, init: any = {}) => worker.fetch(new Request(`https://x.test${path}`, { ...init, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.9', ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}) } }), env);
  const spec = linear({ sensitivity: { skip: true } });
  // No credentials, wrong scope: refused.
  for (const [p, b] of [['/api/lab', undefined], ['/api/lab/queue', undefined], ['/api/lab/runs', spec]] as const) {
    assert.ok([401, 302, 303].includes((await call(p, b ? { method: 'POST', body: JSON.stringify(b) } : {})).status), p);
  }
  assert.equal((await call('/api/lab/queue', { bearer: runner })).status, 403);
  assert.equal((await call('/api/lab/runs', { method: 'POST', body: JSON.stringify(spec), bearer: ci })).status, 403, 'ci cannot queue arbitrary runs');
  assert.equal((await call('/api/lab/observations', { method: 'POST', body: JSON.stringify({ metric: 'y', value: 1, source: 's', consented: true }), bearer: ci })).status, 403);
  // Queue directly (the owner's dashboard path is covered by the session tests), then the runner pulls and reports.
  const { enqueueLab } = await import('../src/lab/queue.js');
  const { d1Adapter } = await import('../src/store/sql.js');
  const store = new Store(d1Adapter(DB as any));
  const q = await enqueueLab(store, spec);
  const pulled: any[] = await (await call('/api/lab/queue', { bearer: ci })).json();
  assert.equal(pulled.length, 1); assert.equal(pulled[0].id, q.run.id);
  const rep = runExperiment(pulled[0].spec);
  const ok = await call(`/api/lab/runs/${q.run.id}/report`, { method: 'POST', body: JSON.stringify({ report: rep }), bearer: ci });
  assert.equal(ok.status, 200, await ok.clone().text());
  const again = await enqueueLab(store, spec); assert.equal(again.reused, true, 'identical spec reuses the finished result');
});
