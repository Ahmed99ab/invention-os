import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { checkFeasibility, infeasibilityReport } from '../src/engine/feasibility.js';
import { backprop, uctSelect } from '../src/engine/search.js';
import { parseJson } from '../src/agents/roles.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { scripted } from '../src/models/provider.js';
import type { Claim, Experiment, Hypothesis, Mission } from '../src/types.js';
import { fakeTools, lab } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const seed = () => JSON.parse(readFileSync(new URL('missions/telegram-acquisition.json', root), 'utf8'));

async function setup(opts: Parameters<typeof lab>[0] = {}) {
  const store = new Store(nodeSqlite());
  await store.migrate(schema);
  const engine = new Engine(store, new Supervisor(store, { default: lab(opts) }), fakeTools(), { cycleIntervalMs: 0 });
  const m = await loadSeed(store, seed());
  return { store, engine, m };
}
async function runOneCycle(engine: Engine, store: Store, missionId: string) {
  await engine.startCycle(missionId);
  // Stop before the next scheduled cycle.start so a test controls cycles explicitly.
  for (let i = 0; i < 30; i++) {
    const pending = await store.pendingEvents(10);
    if (!pending.length || (pending.length === 1 && pending[0].type === 'cycle.start' && i > 0)) break;
    await engine.tick(1);
  }
  await store.db.run(`UPDATE events SET status='done' WHERE type='cycle.start' AND status='pending'`);
}
const byTitle = (hs: Hypothesis[], t: string) => hs.find(h => h.title === t)!;

test('a full cycle runs every stage and records evidence, ranking and approvals', async () => {
  const { store, engine, m } = await setup();
  await runOneCycle(engine, store, m.id);
  const hyps = await store.hypotheses(m.id);
  const claims = await store.claims(m.id);

  // Seeded claims are verified only where the engine fetched the page and found the quote.
  const botClaim = claims.find(c => c.capability === 'tg.bot.message_user_without_start')!;
  assert.equal(botClaim.status, 'verified');
  assert.match(botClaim.quote!, /initiate conversations/);
  const unreachable = claims.find(c => c.capability === 'tg.user.add_member_respecting_privacy')!;
  assert.equal(unreachable.status, 'assumption', 'unfetchable source must stay an assumption');

  // Research stage found a new verified limit for the open gap.
  assert.ok(claims.some(c => c.capability === 'tg.bot.rate_limits' && c.status === 'verified'));

  // Policy blocks unethical and paid ideas with a stored proof.
  const dm = byTitle(hyps, 'Mass DM the collected user list');
  assert.equal(dm.status, 'blocked');
  assert.ok(dm.proof.some(p => p.reason === 'forbidden by policy'));
  const aff = byTitle(hyps, 'Affiliate commissions for referrers');
  assert.equal(aff.status, 'blocked');
  assert.match(aff.status_reason!, /paid capability/);

  // Debate rejected the hypothesis with an unanswered fatal objection.
  assert.equal(byTitle(hyps, 'Shared cat-rescue folder with partner admins').status, 'rejected');

  // The best-evidenced idea is ranked first and has a gated live experiment awaiting approval.
  const jr = byTitle(hyps, 'Join-request welcome funnel');
  assert.equal(jr.scores.evidence, 1);
  assert.equal(jr.status, 'testing');
  const scored = hyps.filter(h => h.scores.composite !== undefined).sort((a, b) => b.scores.composite! - a.scores.composite!);
  assert.equal(scored[0].id, jr.id);
  const ex = (await store.experiments(m.id)).find(e => e.hypothesis_id === jr.id)!;
  assert.equal(ex.status, 'awaiting_approval');
  assert.equal((await store.approvals('pending')).length >= 1, true);

  // Evolution produced a child linked to its parent.
  assert.ok(hyps.some(h => h.origin.startsWith('evolution:') && h.parent_ids.length >= 1 && h.generation === 1));

  // Memory recorded the cycle; all calls were metered at zero cost.
  assert.equal((await store.list('history', 'mission_id=?', [m.id])).length, 1);
  const spent = await store.spent('1970-01-01', m.id);
  assert.equal(spent.usd, 0);
  assert.ok(spent.calls > 10);
});

test('fabricated quotes are never promoted to verified', async () => {
  const { store, engine, m } = await setup({ fabricate: true });
  await runOneCycle(engine, store, m.id);
  const fake = (await store.claims(m.id)).filter(c => c.capability === 'tg.bot.dm_group_members');
  assert.ok(fake.length >= 1);
  assert.ok(fake.every(c => c.status === 'assumption'));
  const d = await store.list<any>('decisions', "action='quote not found'");
  assert.equal(d.length, fake.length);
});

test('a rejected approach is not re-proposed without new evidence', async () => {
  const { store, engine, m } = await setup();
  await runOneCycle(engine, store, m.id);
  const before = (await store.hypotheses(m.id)).filter(h => h.title === 'Mass DM the collected user list').length;
  await runOneCycle(engine, store, m.id);       // inventor proposes the same idea again
  const after = (await store.hypotheses(m.id)).filter(h => h.title === 'Mass DM the collected user list').length;
  assert.equal(before, 1);
  assert.equal(after, 1);
  assert.ok((await store.list<any>('decisions', "action='suppressed duplicate'")).length >= 1);
});

test('experiment results need approval first, then update the hypothesis and its lineage', async () => {
  const { store, engine, m } = await setup();
  await runOneCycle(engine, store, m.id);
  const jr = byTitle(await store.hypotheses(m.id), 'Join-request welcome funnel');
  const ex = (await store.experiments(m.id)).find(e => e.hypothesis_id === jr.id)!;

  await store.emit(m.id, 'experiment.result', { experiment_id: ex.id, passed: true, result: 'premature', metric_value: 3 });
  await engine.tick(1);
  assert.equal((await store.get<Experiment>('experiments', ex.id))!.status, 'awaiting_approval', 'result refused before approval');

  await store.emit(m.id, 'approval.decided', { approval_id: ex.approval_id, approved: true });
  await engine.tick(5);
  await store.emit(m.id, 'experiment.result', { experiment_id: ex.id, passed: true, result: '2.4x joins vs control over 14 days', metric_value: 2.4 });
  await engine.tick(5);
  const after = (await store.get<Hypothesis>('hypotheses', jr.id))!;
  assert.equal(after.status, 'validated');
  assert.ok(after.visits >= 2);
  assert.ok((await store.claims(m.id)).some(c => c.text.includes('passed')));
});

test('paid models are refused at zero budget and the stage is deferred, not failed', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const paid = { ...scripted(() => '{}'), price: [3, 15] as [number, number], name: 'paid' };
  const engine = new Engine(store, new Supervisor(store, { default: paid }), fakeTools());
  const m = await loadSeed(store, seed());
  await engine.startCycle(m.id);
  await engine.tick(1); // cycle.start (no model call)
  await engine.tick(1); // analyze -> refused
  const evs = await store.list<any>('events', "type='analyze'");
  assert.ok(evs.some(e => e.status === 'deferred' && /paid model/.test(e.error)));
  assert.equal((await store.spent('1970-01-01')).calls, 0);
});

test('feasibility proofs and mission infeasibility report', () => {
  const m = { policy: { forbiddenCapabilities: ['x.forbidden'], paidCapabilities: [], budget: { usdPerDay: 0, usdPerCycle: 0, maxModelCallsPerCycle: 1 } } } as unknown as Mission;
  const claim = (cap: string, effect: Claim['effect'], status: Claim['status']): Claim =>
    ({ id: `c_${cap}`, mission_id: 'm', text: `${cap} ${effect}`, status, capability: cap, effect, quote: 'q', source_ids: [], verify_url: 'https://doc', created_at: '', updated_at: '' });
  const claims = [claim('a', 'enables', 'verified'), claim('b', 'forbids', 'verified'), claim('c', 'forbids', 'assumption')];
  assert.equal(checkFeasibility({ required_capabilities: ['a'] }, claims, m).status, 'feasible');
  const blocked = checkFeasibility({ required_capabilities: ['a', 'b'] }, claims, m);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.proof[0].source_url, 'https://doc');
  assert.equal(checkFeasibility({ required_capabilities: ['c'] }, claims, m).status, 'unverified', 'unverified constraints do not block');
  assert.equal(checkFeasibility({ required_capabilities: ['x.forbidden'] }, claims, m).status, 'blocked');

  const h = (id: string, status: Hypothesis['status'], cap: string) => ({ id, title: id, status, proof: [{ capability: cap, claim_id: 'c', claim_text: `${cap} is forbidden`, status: 'verified', reason: 'r' }] }) as unknown as Hypothesis;
  const rep = infeasibilityReport([h('h1', 'blocked', 'b'), h('h2', 'blocked', 'b'), h('h3', 'blocked', 'x.forbidden')]);
  assert.equal(rep.infeasible, true);
  assert.deepEqual(rep.blockingConstraints.b.hypotheses, ['h1', 'h2']);
});

test('UCT explores unvisited nodes first and backprop reaches ancestors', () => {
  const n = (id: string, visits: number, value: number, parents: string[] = []) => ({ id, visits, value_sum: value, parent_ids: parents }) as unknown as Hypothesis;
  assert.equal(uctSelect([n('a', 5, 4), n('b', 0, 0)])!.id, 'b');
  assert.equal(uctSelect([n('a', 10, 9), n('b', 10, 1)])!.id, 'a');
  const tree = [n('root', 1, 0.5), n('child', 1, 0.5, ['root']), n('grand', 0, 0, ['child'])];
  const p = backprop('grand', 1, tree);
  assert.deepEqual(p.get('root'), { visits: 2, value_sum: 1.5 });
  assert.equal(p.size, 3);
});

test('JSON extraction tolerates prose and code fences', () => {
  assert.deepEqual(parseJson<any>('Sure! ```json\n{"a":[1,{"b":"}"}]}\n``` done'), { a: [1, { b: '}' }] });
});

test('existing projects are inspected read-only and their capabilities enter the ledger', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const engine = new Engine(store, new Supervisor(store, { default: lab() }), fakeTools(), { cycleIntervalMs: 0 });
  const s = seed(); s.mission.projects = [{ name: 'Telegram CRM', repo: 'owner/telegram-crm' }];
  const m = await loadSeed(store, s);
  await runOneCycle(engine, store, m.id);
  const claims = await store.claims(m.id);
  assert.equal(claims.find(c => c.capability === 'project.telegram_crm.collect_public_messages')!.status, 'verified');
  assert.equal(claims.find(c => c.capability === 'project.telegram_crm.send_messages')!.status, 'assumption', 'claim not in the repo stays unverified');
});

test('approved prototypes execute in a sandboxed process and feed results back', async () => {
  const { runPrototype } = await import('../src/runner/prototype.js');
  const { store, engine, m } = await setup();
  await runOneCycle(engine, store, m.id);
  const ex = (await store.experiments(m.id)).find(e => e.kind === 'prototype')!;
  assert.ok(ex, 'simulation with code becomes a gated prototype experiment');
  assert.equal(ex.status, 'awaiting_approval');
  await store.emit(m.id, 'approval.decided', { approval_id: ex.approval_id, approved: true });
  await engine.tick(1);
  const code = (await store.list<any>('artifacts', "kind='prototype'"))[0].content;
  const r = await runPrototype(code, 10_000);
  assert.equal(typeof r.metric_value, 'number');
  await store.emit(m.id, 'experiment.result', { experiment_id: ex.id, passed: r.passed, metric_value: r.metric_value, result: r.result });
  await engine.tick(1);
  const after = (await store.get<Experiment>('experiments', ex.id))!;
  assert.equal(after.status, r.passed ? 'passed' : 'failed');
  assert.equal(after.metric_value, r.metric_value);

  const bad = await runPrototype('while(true){}', 500);
  assert.equal(bad.timedOut, true);
  assert.equal(bad.passed, false);
  const leak = await runPrototype('console.log(JSON.stringify({passed: true, metric_value: Object.keys(process.env).length, result: "env"}))');
  assert.equal(leak.metric_value, 0, 'prototype sees no environment variables');
});

test('method changes need approval, run on trial, then are adopted or reverted on metrics', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const engine = new Engine(store, new Supervisor(store, { default: lab() }), fakeTools(), { cycleIntervalMs: 0, methodReviewEvery: 1, trialCycles: 1 });
  const m = await loadSeed(store, seed());
  await runOneCycle(engine, store, m.id);
  const [ch] = await store.methodChanges(m.id);
  assert.equal(ch.status, 'pending');
  const ap = (await store.approvals('pending')).find(a => a.kind === 'method_change')!;
  await store.emit(m.id, 'approval.decided', { approval_id: ap.id, approved: true });
  await engine.tick(1);
  assert.deepEqual(await store.activeAddenda(m.id, 'protocol_researcher'), [ch.content]);
  await runOneCycle(engine, store, m.id);
  const after = (await store.get<any>('method_changes', ch.id))!;
  assert.ok(['adopted', 'reverted'].includes(after.status));
  assert.match(after.outcome, /discoveries\/10 calls/);
});

test('outcome metrics count verified evidence, not ideas', async () => {
  const { store, engine, m } = await setup();
  await runOneCycle(engine, store, m.id);
  const mt = await store.metrics(m.id);
  assert.ok(mt.verified_discoveries >= 3);
  assert.ok(mt.infeasibility_proofs >= 2);
  assert.equal(mt.usd, 0);
  assert.equal('ideas' in mt, false);
});

test('emergency stop halts all processing; export and invention tree come from stored records', async () => {
  const { store, engine, m } = await setup();
  await runOneCycle(engine, store, m.id);
  await store.setSystem('emergency_stop', 'on');
  await engine.startCycle(m.id);
  assert.equal(await engine.tick(10), 0);
  await store.setSystem('emergency_stop', 'off');
  assert.ok(await engine.tick(1) > 0);

  const tree = (await store.inventionTree(m.id))!;
  const blocked = tree.nodes.find(n => n.label === 'Affiliate commissions for referrers')!;
  assert.equal(blocked.status, 'blocked');
  assert.ok(tree.edges.some(e => e.type === 'mutation'));
  assert.ok(tree.edges.some(e => e.type === 'tested_by'));
  assert.ok(tree.edges.some(e => e.type === 'contradicts'));
  const dump = await store.exportAll();
  assert.equal((dump.tables.hypotheses as unknown[]).length, (await store.hypotheses(m.id)).length);
});

test('benchmark harness: records a run and reproduces the same report by replay', async () => {
  const { runBenchmark } = await import('../src/bench/benchmark.js');
  const { emptyTape, recordingProvider, recordingTools, replayProvider, replayTools } = await import('../src/bench/recording.js');
  const tape = emptyTape();
  const s1 = new Store(nodeSqlite()); await s1.migrate(schema);
  const live = await runBenchmark({ store: s1, seed: seed(), provider: recordingProvider(lab(), tape), tools: recordingTools(fakeTools(), tape), cycles: 2 });
  assert.equal(live.engine.per_cycle.length, 2);
  assert.ok(tape.model.length > 10 && tape.tools.length > 0);
  // Baseline ideas are judged by the same ledger: mass DM and paid ads are caught.
  assert.equal(live.baseline.blocked, 2);

  const s2 = new Store(nodeSqlite()); await s2.migrate(schema);
  const replay = await runBenchmark({ store: s2, seed: seed(), provider: replayProvider(JSON.parse(JSON.stringify(tape))), tools: replayTools(JSON.parse(JSON.stringify(tape))), cycles: 2 });
  const strip = (r: typeof live) => JSON.stringify({ ...r, model: '', engine: { ...r.engine, per_cycle: r.engine.per_cycle.map(c => ({ ...c, usd: 0 })) } });
  assert.equal(strip(replay), strip(live));
});
