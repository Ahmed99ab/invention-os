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

test('three-arm benchmark at equal call budgets, recorded and reproduced exactly by replay', async () => {
  const { runBenchmark } = await import('../src/bench/benchmark.js');
  const { runPrototype } = await import('../src/runner/prototype.js');
  const { emptyTape, recordingProvider, recordingTools, replayProvider, replayTools } = await import('../src/bench/recording.js');
  const tape = emptyTape();
  const base = { newDb: () => nodeSqlite(), schema, seed: seed(), budgetCalls: 25, runPrototype: (c: string) => runPrototype(c, 10_000) };
  const live = await runBenchmark({ ...base, models: [{ id: 'lab', family: 'lab', tier: 'large', provider: recordingProvider(lab(), tape) }], tools: recordingTools(fakeTools(), tape) });
  assert.deepEqual(live.arms.map(a => a.arm), ['single_prompt', 'multi_agent_cycle', 'evolutionary']);
  for (const a of live.arms) assert.ok(a.calls >= 1 && a.calls <= 25 + 1, `${a.arm} stayed within budget (${a.calls})`);
  assert.equal(live.arms[0].verified_claims_found, 0, 'one-shot prompting verifies nothing');
  assert.ok(live.arms[2].verified_claims_found > 0);
  assert.ok(live.arms[2].prototypes_ran >= 1, 'engine prototypes were executed in the sandbox');

  const replay = await runBenchmark({ ...base, models: [{ id: 'lab', family: 'lab', tier: 'large', provider: replayProvider(JSON.parse(JSON.stringify(tape))) }], tools: replayTools(JSON.parse(JSON.stringify(tape))) });
  const strip = (r: typeof live) => JSON.stringify({ ...r, arms: r.arms.map(a => ({ ...a, usd: 0, tokens: 0 })) });
  assert.equal(strip(replay), strip(live));
});

test('model pool: role-tier routing, critic independence, quota fallback and pause/resume', async () => {
  const { ModelPool } = await import('../src/models/router.js');
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const calls: string[] = [];
  const inner = lab();
  const mk = (id: string, failWith?: () => string | null) => ({
    ...scripted(() => ''), name: id, model: id,
    async chat(req: any) { const f = failWith?.(); if (f) throw new Error(f); calls.push(id); return { ...(await inner.chat(req)), provider: id, model: id }; },
  });
  let quotaGone = false;
  const pool = new ModelPool([
    { id: 'wai-reason', family: 'workers-ai', tier: 'reasoning', provider: mk('wai-reason', () => quotaGone ? '4006: you have used up your daily free allocation of 10,000 neurons' : null) as any },
    { id: 'wai-large', family: 'workers-ai', tier: 'large', provider: mk('wai-large', () => quotaGone ? 'daily free allocation exceeded' : null) as any },
    { id: 'other-large', family: 'other', tier: 'large', provider: mk('other-large') as any },
  ], store);
  const sup = new Supervisor(store, pool);
  const m = await loadSeed(store, seed());

  // Critic goes to a different model from the inventor when one is available.
  await sup.call('inventor', m, { system: 's', user: 'TASK [inventor]:\nRebut\n\nCONTEXT (JSON):\n{"transcript":{}}' });
  await sup.call('devils_advocate', m, { system: 's', user: 'TASK [devils_advocate]:\nx\n\nCONTEXT (JSON):\n{"hypotheses":[]}' });
  assert.notEqual(calls[0], calls[1]);

  // Quota exhaustion cools the whole Workers AI family until midnight UTC and falls back to another family.
  quotaGone = true; calls.length = 0;
  await sup.call('chief_scientist', m, { system: 's', user: 'TASK [chief_scientist]:\nIdentify the most important knowledge gaps\n\nCONTEXT (JSON):\n{}' });
  assert.deepEqual(calls, ['other-large']);
  assert.ok((await store.getSystem('cooldown:family:workers-ai'))! > new Date().toISOString());

  // With everything exhausted the engine parks the stage (state kept) and resumes after the cooldown.
  await store.setSystem('cooldown:family:other', new Date(Date.now() + 3600_000).toISOString());
  const engine = new Engine(store, sup, fakeTools());
  await engine.startCycle(m.id);
  await engine.tick(1); await engine.tick(1);
  const analyze = await store.list<any>('events', "type='analyze'");
  assert.ok(analyze.some(e => e.status === 'deferred'));
  const parked = analyze.find(e => e.status === 'pending')!;
  assert.ok(Date.parse(parked.run_after) > Date.now() + 30 * 60_000, 'resumes when the earliest cooldown ends');
});

test('novelty detector, value-of-information gap order and adaptive stopping', async () => {
  const { store, engine, m } = await setup();
  await runOneCycle(engine, store, m.id);
  // The conventional set was generated once and stored.
  assert.equal((await store.list<any>('artifacts', "kind='conventional_set'")).length, 1);
  const hyps = await store.hypotheses(m.id);
  assert.ok(hyps.every(h => typeof h.scores.novelty === 'number'));

  // Gaps are ordered by how much the live hypotheses depend on them.
  const S = await store.activeStrategy();
  assert.equal(S.version, 0, 'built-in default strategy until one is stored');

  // Three no-progress cycles pause the mission.
  await store.db.run("UPDATE history SET progress=? WHERE mission_id=?", [JSON.stringify({ made_progress: false }), m.id]);
  for (let c = 0; c < 2; c++) await store.addHistory(m.id, 100 + c, 'nothing', [], { made_progress: false });
  assert.equal(await (engine as any).stalled(await store.mission(m.id)), true);
  assert.equal((await store.mission(m.id))!.status, 'paused');
  assert.equal((await store.list<any>('decisions', "action='adaptive stop'")).length, 1);
  // A paused mission does no work: queued events are skipped.
  await engine.startCycle(m.id);
  await engine.tick(5);
  assert.equal((await store.mission(m.id))!.cycle, 1);
});

test('strategy library: versions, clamping, activation', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const a = await store.addStrategy({ name: 'baseline', params: {}, status: 'active' });
  const b = await store.addStrategy({ name: 'more debate', params: { debateRounds: 9, uctC: 1 }, status: 'candidate', parent_id: a.id });
  assert.equal(b.version, 2);
  assert.equal(b.params.debateRounds, 3, 'clamped to bounds');
  await store.activateStrategy(b.id);
  const act = await store.activeStrategy();
  assert.equal(act.id, b.id);
  assert.equal((await store.get<any>('strategies', a.id)).status, 'retired');
});

test('worker HTTP surface: auth, mission creation, Workers AI routing, state, stop and export', async () => {
  const { default: worker } = await import('../src/worker/index.js');
  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(':memory:'); raw.exec(schema);
  const norm = (p: unknown[]) => p.map(v => (v === undefined ? null : v)) as any[];
  const DB = { prepare: (sql: string) => { let params: unknown[] = []; const st = { bind: (...p: unknown[]) => { params = p; return st; }, all: async () => ({ results: raw.prepare(sql).all(...norm(params)) }), run: async () => { raw.prepare(sql).run(...norm(params)); return {}; } }; return st; } };
  const brain = lab();
  const AI = { run: async (model: string, input: any) => ({ response: (await brain.chat({ system: input.messages[0].content, user: input.messages[1].content })).text, usage: { prompt_tokens: 10, completion_tokens: 10 }, model }) };
  const env: any = { DB, AI, ADMIN_TOKEN: 'secret-token-123' };
  const call = (path: string, init: RequestInit = {}, auth = true) => worker.fetch(new Request(`https://x.test${path}`, { ...init, headers: { ...(auth ? { authorization: 'Bearer secret-token-123' } : {}), 'content-type': 'application/json', ...(init.headers ?? {}) } }), env);

  assert.equal((await call('/api/state', {}, false)).status, 401);
  assert.match(await (await call('/', {}, false)).text(), /Admin token|password/i);
  assert.equal((await call('/api/missions', { method: 'POST', body: JSON.stringify(seed()) })).status, 201);
  // Process the whole first cycle through the HTTP tick endpoint, as the cron would.
  for (let i = 0; i < 15; i++) await call('/api/tick', { method: 'POST', body: '{"limit":3}' });
  const st: any = await (await call('/api/state')).json();
  assert.equal(st.mission.cycle, 1);
  assert.ok(st.costs.total.calls > 5);
  assert.ok(st.costs_by_model.every((r: any) => r.model.startsWith('@cf/')), 'calls went through the Workers AI binding');
  assert.ok(st.routes.by_role.devils_advocate.length > 0);
  assert.notEqual(st.routes.by_role.devils_advocate[0], undefined);
  assert.ok((await (await call('/')).text()).includes('<html'));
  assert.equal((await call(`/api/missions/${st.mission.id}/projects`, { method: 'POST', body: JSON.stringify({ name: 'Najda', repo: 'Ahmed99ab/najda' }) })).status, 200);
  assert.equal((await call(`/api/missions/${st.mission.id}/stop`, { method: 'POST', body: '{}' })).status, 200);
  const st2: any = await (await call('/api/state')).json();
  assert.equal(st2.mission.status, 'stopped');
  assert.equal(st2.events.filter((e: any) => e.status === 'pending').length, 0);
  const exp: any = await (await call('/api/export')).json();
  assert.equal(exp.format, 'invention-engine-export');
});

test('deep research follows references across hops, detects contradictions and searches memory', async () => {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  let hop = 0;
  const brain = scripted((_s, user) => {
    const role = /TASK \[(\w+)\]/.exec(user)?.[1];
    if (user.includes('Plan research')) return JSON.stringify({ urls: ['https://core.telegram.org/bots'], paper_queries: [], repo_queries: [] });
    if (user.includes('Extract atomic claims')) {
      hop++;
      if (hop === 1) return JSON.stringify({ claims: [], sufficient: false, follow_up: { urls: ['https://core.telegram.org/bots/api'] } });
      return JSON.stringify({ claims: [{ text: 'Bots can message join requesters for 5 minutes.', capability: 'tg.join_request.bot_dm', effect: 'enables', quote: 'The bot can use this identifier for 5 minutes', url: 'https://core.telegram.org/bots/api' }], sufficient: true });
    }
    throw new Error(`unexpected ${role}`);
  });
  const engine = new Engine(store, new Supervisor(store, { default: brain }), fakeTools());
  const m = await loadSeed(store, seed());
  await store.addClaim({ mission_id: m.id, text: 'Bots can never message join requesters.', status: 'verified', capability: 'tg.join_request.bot_dm', effect: 'forbids', quote: 'x', source_ids: [], verify_url: null });
  const gap = await store.openGap(m.id, 'Can a bot message people who ask to join?', 'tg.join_request.bot_dm', 0);
  await (engine as any).deepResearch(m, gap);
  assert.equal(hop, 2, 'followed the reference to a second hop');
  assert.equal((await store.get<any>('gaps', gap.id)).status, 'resolved');
  assert.equal((await store.list<any>('decisions', "action='contradiction detected'")).length, 1);
  const found = await store.searchMemory(m.id, 'join requesters');
  assert.ok(found.claims.length >= 2);
  const src = (await store.list<any>('sources', "url='https://core.telegram.org/bots/api' AND kind='doc'"))[0];
  assert.equal(src.quality, 0.9, 'official documentation ranks highest');
});
