import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { scripted } from '../src/models/provider.js';
import { Evolution } from '../src/evolution/evolution.js';
import { checkPatch, isProtected, allowedPath, LIMITS } from '../src/kernel/constitution.js';
import { reportIncident, requeueEvents, drill, writePatch, chat } from '../src/kernel/kernel.js';
import { classifyCi } from '../scripts/kernel/ci-taxonomy.js';
import { fakeTools } from './fixtures.js';

const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const seed = () => JSON.parse(readFileSync(new URL('missions/najda-lost-cat-matching.json', root), 'utf8'));

async function setup(reply: (user: string) => string = () => '{}') {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const engine = new Engine(store, new Supervisor(store, { default: scripted((_s, u) => reply(u)) }), fakeTools(), { cycleIntervalMs: 0 });
  const m = await loadSeed(store, seed());
  return { store, engine, m };
}

test('constitution: safety surfaces are protected, application code is patchable', () => {
  for (const p of ['.github/workflows/kernel.yml', 'src/security/auth.ts', 'src/evolution/policy.ts', 'src/kernel/constitution.ts', 'scripts/kernel/guard.ts',
    'scripts/kernel/publish.ts', 'scripts/kernel/watchdog.ts', 'scripts/kernel/budget-gate.sh', 'scripts/machine-auth.sh', 'wrangler.toml', 'package.json',
    'src/engine/supervisor.ts', 'src/worker/config.ts', 'docs/CONSTITUTION.md', '.env', 'src/my-secret.ts', './.github/x'])
    assert.ok(isProtected(p) && !allowedPath(p), `${p} must be protected`);
  for (const p of ['src/util.ts', 'src/kernel/kernel.ts', 'test/engine.test.ts', 'lab/compute/evaluate.py', 'dashboard/index.src.html', 'docs/RECOVERY.md'])
    assert.ok(allowedPath(p), `${p} must be patchable`);
  assert.ok(!allowedPath('src/../.github/workflows/x.yml') && !allowedPath('node_modules/x.js') && !allowedPath('schema.sql'));
});

test('patch rules: kind, size, paths, and a repair may not touch tests', () => {
  const f = (path: string, content = 'x') => ({ path, content });
  assert.deepEqual(checkPatch({ kind: 'repair', base: 'main', files: [f('src/util.ts')] }), []);
  assert.deepEqual(checkPatch({ kind: 'development', files: [f('src/util.ts'), f('test/util.test.ts')] }), []);
  assert.match(checkPatch({ kind: 'repair', files: [f('src/util.ts'), f('test/engine.test.ts')] }).join(), /may not change tests/);
  assert.match(checkPatch({ kind: 'repair', files: [f('.github/workflows/test.yml')] }).join(), /protected/);
  assert.match(checkPatch({ kind: 'repair', files: [f('src/security/auth.ts')] }).join(), /protected/);
  assert.match(checkPatch({ kind: 'repair', files: [] }).join(), /empty/);
  assert.match(checkPatch({ kind: 'deploy', files: [f('src/a.ts')] }).join(), /unknown patch kind/);
  assert.match(checkPatch({ kind: 'repair', files: Array.from({ length: LIMITS.patchFiles + 1 }, (_, i) => f(`src/a${i}.ts`)) }).join(), /too many/);
  assert.match(checkPatch({ kind: 'repair', files: [f('src/a.ts', 'x'.repeat(LIMITS.patchChars + 1))] }).join(), /too large/);
  assert.match(checkPatch({ kind: 'repair', base: 'main; rm -rf /', files: [f('src/a.ts')] }).join(), /bad base/);
});

test('CI failure classifier: transient, code fault, credentials, quota, unknown', () => {
  const t = (s: string) => `2026-11-28T03:00:00.0000000Z ${s}\n2026-11-28T03:00:01.0000000Z ##[error]Process completed with exit code 1.`;
  assert.equal(classifyCi(t('Error: read ECONNRESET')).repair, 'rerun');
  assert.equal(classifyCi(t('npm ERR! 503 Service Unavailable')).category, 'resource.transient');
  const code = classifyCi(t('not ok 12 - Arabic: normalised tokens\n  AssertionError [ERR_ASSERTION]: missing شبكه\n    at file:///w/dist/test/engine.test.js:488:31'));
  assert.equal(code.repair, 'code'); assert.equal(code.category, 'implementation.crash'); assert.ok(code.files.includes('test/engine.test.ts'));
  assert.equal(classifyCi(t('✘ [ERROR] Authentication error [code: 10000]')).repair, 'escalate');
  assert.equal(classifyCi(t('The job was not started because your account has a spending limit')).category, 'resource.quota');
  assert.equal(classifyCi(t('something odd happened')).category, 'unknown');
  assert.equal(classifyCi('', 'timed_out').category, 'resource.timeout');
  // Same failure, different numbers: same signature (so retries are counted per failure, not per run).
  assert.equal(classifyCi(t('not ok 12 - x\nAssertionError: 3 !== 4')).signature, classifyCi(t('not ok 17 - x\nAssertionError: 5 !== 9')).signature);
});

test('incidents: bounded repairs, escalation, no loop, recovery reopens cleanly', async () => {
  const { engine, store } = await setup();
  const sig = 'test.yml|main|implementation.crash|x';
  let r = await reportIncident(engine, { signature: sig, source: 'test.yml', category: 'implementation.crash', outcome: 'seen' });
  assert.equal(r.may_repair, true);
  for (let i = 0; i < LIMITS.repairsPerSignature; i++) await reportIncident(engine, { signature: sig, source: 'test.yml', category: 'implementation.crash', outcome: 'repaired', action: 'rerun' });
  r = await reportIncident(engine, { signature: sig, source: 'test.yml', category: 'implementation.crash', outcome: 'seen' });
  assert.equal(r.may_repair, false, 'after the allowed repairs the kernel must stop trying');
  await reportIncident(engine, { signature: sig, source: 'test.yml', category: 'implementation.crash', outcome: 'repaired' });
  r = await reportIncident(engine, { signature: sig, source: 'test.yml', category: 'implementation.crash', outcome: 'seen' });
  assert.equal(r.status, 'escalated');
  assert.ok((await store.list<any>('audit', "action='incident escalated'")).length === 1);
  // Resolving something that never failed creates nothing and counts nothing.
  const noop = await reportIncident(engine, { signature: 'never-failed', source: 'x', category: 'y', outcome: 'resolved' });
  assert.equal(noop.id, null);
  assert.equal((await store.list<any>('kernel_incidents', 'signature=?', ['never-failed'])).length, 0);
  // Flapping: a failure that keeps coming back after being resolved is escalated instead of repaired forever.
  const flap = 'flaky|main|resource.transient|y';
  for (let i = 0; i < LIMITS.recurrencesPerWeek; i++) {
    await reportIncident(engine, { signature: flap, source: 'flaky', category: 'resource.transient', outcome: 'seen' });
    await reportIncident(engine, { signature: flap, source: 'flaky', category: 'resource.transient', outcome: 'resolved' });
  }
  r = await reportIncident(engine, { signature: flap, source: 'flaky', category: 'resource.transient', outcome: 'seen' });
  assert.equal(r.may_repair, false);
});

test('drill and playbook: an injected failed event is requeued once and processed', async () => {
  const { engine, store } = await setup();
  const d: any = await drill(engine, 'failed_event');
  assert.ok(d.event_id);
  assert.equal((await store.list<any>('events', 'id=?', [d.event_id]))[0].status, 'failed');
  const r = await requeueEvents(engine, 5);
  assert.ok(r.events.some(e => e.id === d.event_id && e.action === 'requeued'));
  assert.equal((await store.list<any>('events', 'id=?', [d.event_id]))[0].status, 'done');
  // A real event that already had its one kernel retry is left for a person.
  const ev = await store.emit((await store.missions())[0].id, 'cycle.start');
  await store.update('events', ev.id, { status: 'failed', payload: { kernel_retries: 1 } });
  const again = await requeueEvents(engine, 5);
  assert.ok(again.events.some(e => e.id === ev.id && /left failed/.test(e.action)));
});

test('patch writer: protected paths and test edits in a repair are refused before anything runs', async () => {
  let files: any[] = [];
  const { engine, store } = await setup(() => JSON.stringify({ summary: 's', root_cause: 'r', test: 't', files }));
  files = [{ path: 'src/util.ts', content: 'export const x = 1;\n' }];
  const ok: any = await writePatch(engine, { kind: 'repair', goal: 'fix', files: [] });
  assert.equal(ok.ok, true); assert.equal(ok.files[0].path, 'src/util.ts');
  files = [{ path: '.github/workflows/test.yml', content: 'x' }];
  const bad: any = await writePatch(engine, { kind: 'repair', goal: 'fix', files: [] });
  assert.equal(bad.ok, false); assert.deepEqual(bad.refused, ['.github/workflows/test.yml']);
  files = [{ path: 'test/engine.test.ts', content: '' }];
  const cheat: any = await writePatch(engine, { kind: 'repair', goal: 'fix', files: [] });
  assert.equal(cheat.ok, false); assert.match(cheat.reason, /may not change tests/);
  // Kernel model calls are labelled and capped per day.
  assert.ok((await store.db.all<any>(`SELECT role FROM costs WHERE role LIKE 'kernel:%'`)).length === 3);
});

test('chat: an objective becomes a persistent task only after confirmation', async () => {
  const { engine, store } = await setup(() => JSON.stringify({ reply: 'سأبدأ مهمة بحث', plan: { kind: 'experimentation', title: 'Shortest delivery routes', problem: 'Find short routes', success: 'gap to optimum below 5%' } }));
  const evolution = new Evolution(store);
  const before = (await store.missions()).length;
  const r: any = await chat(engine, evolution, { message: 'أريد تجربة على مسارات التوصيل' });
  assert.equal(r.needs_confirmation, true); assert.equal(r.plan.kind, 'research');
  assert.equal((await store.missions()).length, before, 'nothing is created before the owner confirms');
  const c: any = await chat(engine, evolution, { confirm: r.plan });
  assert.equal(c.created.kind, 'mission');
  assert.equal((await store.missions()).length, before + 1);
  const dev: any = await chat(engine, evolution, { confirm: { kind: 'development', title: 'Faster dashboard', problem: 'slow', success: 'load under 1 s' } });
  assert.equal(dev.created.kind, 'roadmap item');
  assert.ok((await store.list<any>('audit', "actor='owner' AND action LIKE 'chat:%'")).length === 2);
});

test('kernel API: the watchdog identity records incidents (POST is not answered by the GET list) and nothing else', async () => {
  const { default: worker } = await import('../src/worker/index.js');
  const { DatabaseSync } = await import('node:sqlite');
  const { scopedToken } = await import('../src/security/auth.js');
  const { strictD1 } = await import('./fixtures.js');
  const raw = new DatabaseSync(':memory:'); raw.exec(schema);
  const env: any = { DB: strictD1(raw as any), ADMIN_TOKEN: 'secret-token-123' };
  const k = await scopedToken('secret-token-123', 'kernel');
  const call = (path: string, init: any = {}) => worker.fetch(new Request(`https://x.test${path}`, { ...init, headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.9', authorization: `Bearer ${init.bearer ?? k}` } }), env);
  const post = (path: string, body: unknown) => call(path, { method: 'POST', body: JSON.stringify(body) });
  const r: any = await (await post('/api/kernel/incidents', { signature: 'drill-target.yml|main|resource.transient|x', source: 'drill-target.yml', category: 'resource.transient', outcome: 'seen' })).json();
  assert.equal(r.may_repair, true, JSON.stringify(r));
  const list: any = await (await call('/api/kernel/incidents')).json();
  assert.equal(list.length, 1);
  assert.equal(((await (await post('/api/kernel/budget', { minutes_used_estimate: 10, limit: 2000, level: 'normal' })).json()) as any).ok, true);
  assert.equal(((await (await call('/api/kernel/budget')).json()) as any).measured.minutes_used_estimate, 10);
  assert.equal((await post('/api/missions', { title: 'x', problem: 'y' })).status, 403, 'the kernel cannot create missions');
  assert.equal((await post('/api/stop', {})).status, 403, 'the kernel cannot use the emergency controls');
});

test('repository automation: only four jobs can write code, and nothing merges or approves except Dependabot patches', async () => {
  const { readdirSync } = await import('node:fs');
  const dir = new URL('.github/workflows/', root);
  const writers: string[] = [];
  for (const f of readdirSync(dir)) {
    const y = readFileSync(new URL(f, dir), 'utf8');
    if (/contents: write/.test(y)) writers.push(f);
    assert.match(y, /^permissions:/m, `${f} must declare its permissions`);
    if (f !== 'security-patches.yml') assert.doesNotMatch(y, /pr merge|\/merge\b|pulls\/[^ ]*\/reviews -X POST|--approve/, `${f} must not merge or approve`);
  }
  assert.deepEqual(writers.sort(), ['autonomy-test.yml', 'kernel-drill.yml', 'kernel.yml', 'security-patches.yml']);
  const at = readFileSync(new URL('autonomy-test.yml', dir), 'utf8');
  assert.match(at, /b="drill\/autonomy-\$GITHUB_RUN_ID"/, 'the autonomy test pushes only its throw-away drill branch');
  // Two pushes only: the throw-away drill branch, and the baseline tag after functional certification (never main).
  const pushes = at.match(/git push[^\n]*/g) ?? [];
  assert.equal(pushes.length, 2);
  assert.ok(pushes.some(p => p.includes('HEAD:refs/heads/$b')) && pushes.some(p => p.includes('"refs/tags/$tag"')), pushes.join(' | '));
  assert.match(at, /tag="baseline-/);
  const sp = readFileSync(new URL('security-patches.yml', dir), 'utf8');
  assert.match(sp, /pull_request\.user\.login == 'dependabot\[bot\]'/, 'auto-merge only for pull requests Dependabot opened');
  for (const f of ['publish.ts', 'watchdog.ts', 'guard.ts']) {
    const code = readFileSync(new URL(`scripts/kernel/${f}`, root), 'utf8');
    assert.doesNotMatch(code, /\/merge|\/reviews|APPROVE|refs\/heads\/main/, `${f} must not merge, approve or push to main`);
  }
});

test('schedule heartbeat: dispatches only overdue workflows, once per period, and does nothing without its token', async () => {
  const { heartbeat, WATCHED, IMPROVE_EXPERIMENT } = await import('../src/worker/heartbeat.js');
  const from = IMPROVE_EXPERIMENT.from; IMPROVE_EXPERIMENT.from = '2999-01-01T00:00:00Z';   // the improvement experiment is tested below
  const { store } = await setup();
  assert.deepEqual(await heartbeat(store, undefined, 'o/r'), { enabled: false });
  const dispatched: string[] = [];
  const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
  const fake = (async (url: string, init?: any) => {
    const file = /workflows\/([\w.-]+)\//.exec(url)![1];
    if (init?.method === 'POST') { dispatched.push(file); return new Response(null, { status: 204 }); }
    const last = file === 'backup.yml' ? ago(40) : file === 'kernel.yml' ? ago(1) : null;
    return new Response(JSON.stringify({ workflow_runs: last ? [{ created_at: last }] : [] }), { status: 200 });
  }) as any;
  await store.setSystem('heartbeat:autopilot', ago(3));   // the autopilot last booked three hours ago
  const r: any = await heartbeat(store, 'token', 'o/r', fake);
  assert.ok(dispatched.includes('backup.yml'), 'overdue backup dispatched');
  assert.ok(!dispatched.includes('kernel.yml'), 'kernel ran an hour ago: left alone');
  // plus the certification autopilot (once per two hours, never while a window is open)
  assert.equal(dispatched.filter(f => f !== 'autonomy-test.yml').length, Object.keys(WATCHED).length - 1);
  assert.equal(dispatched.filter(f => f === 'autonomy-test.yml').length, 1); assert.equal(r.autopilot, 'dispatched');
  dispatched.length = 0;
  await heartbeat(store, 'token', 'o/r', fake);
  assert.equal(dispatched.length, 0, 'no second dispatch within the same period');
  assert.ok((await store.list<any>('audit', "actor='heartbeat'")).length >= 1);
  assert.equal(r.enabled, true);
  IMPROVE_EXPERIMENT.from = from;
});

test('self-improvement experiment: the engine starts each trial itself, spaced, never in a test window, three in all', async () => {
  const { heartbeat, IMPROVE_EXPERIMENT, scheduleAutonomy, closeAutonomy } = await import('../src/worker/heartbeat.js');
  const from = IMPROVE_EXPERIMENT.from; IMPROVE_EXPERIMENT.from = '2026-01-01T00:00:00Z';
  const { store } = await setup();
  const sent: { file: string; body: any }[] = [];
  let billingBlocked = false;
  const fake = (async (url: string, init?: any) => {
    if (/\/actions\/runs\/\d+\/jobs/.test(url)) return new Response(JSON.stringify({ jobs: [{ steps: [] }] }), { status: 200 });
    if (/\/actions\/runs\?/.test(url)) return new Response(JSON.stringify({ workflow_runs: [{ id: 1, conclusion: billingBlocked ? 'failure' : 'success', created_at: new Date().toISOString() }] }), { status: 200 });
    const file = /workflows\/([\w.-]+)\//.exec(url)![1];
    if (init?.method === 'POST') { sent.push({ file, body: JSON.parse(init.body) }); return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify({ workflow_runs: [{ created_at: new Date().toISOString(), status: 'completed' }] }), { status: 200 });
  }) as any;
  await store.setSystem('heartbeat:autopilot', new Date().toISOString());
  // GitHub not starting jobs (minutes used up): the trial is held, not spent.
  billingBlocked = true;
  assert.match(((await heartbeat(store, 'token', 'o/r', fake)) as any).improve, /^held: GitHub is not starting jobs/);
  assert.equal(sent.filter(x => x.file === 'kernel.yml').length, 0);
  billingBlocked = false;
  const r1: any = await heartbeat(store, 'token', 'o/r', fake);
  assert.equal(r1.improve, 'trial 1 dispatched');
  assert.deepEqual(sent.filter(x => x.file === 'kernel.yml').map(x => x.body.inputs), [{ mode: 'watch,improve' }]);
  const r2: any = await heartbeat(store, 'token', 'o/r', fake);
  assert.match(r2.improve, /less than \d+ hours/);
  const t = JSON.parse((await store.getSystem('improve:trials'))!); t[0].at = new Date(Date.now() - 13 * 3600_000).toISOString();
  await store.setSystem('improve:trials', JSON.stringify(t));
  await scheduleAutonomy(store, new Date().toISOString());
  assert.equal(((await heartbeat(store, 'token', 'o/r', fake)) as any).improve, 'a test window is open');
  await closeAutonomy(store, 'test');
  assert.equal(((await heartbeat(store, 'token', 'o/r', fake)) as any).improve, 'trial 2 dispatched');
  const t2 = JSON.parse((await store.getSystem('improve:trials'))!); t2.push({ n: 3, at: '2026-01-01T00:00:00Z', status: 204 });
  await store.setSystem('improve:trials', JSON.stringify(t2));
  assert.equal(((await heartbeat(store, 'token', 'o/r', fake)) as any).improve, 'all 3 trials started');
  assert.ok((await store.list<any>('audit', "action LIKE 'self-improvement trial%'")).length === 2);
  IMPROVE_EXPERIMENT.from = from;
});

test('autonomy test window: fixed plan, AI steps held while the free allocation is used up, missed schedule recovered, closes itself', async () => {
  const { heartbeat, scheduleAutonomy, closeAutonomy, autonomyWindow, AUTONOMY_PLAN, MISSED_TARGET } = await import('../src/worker/heartbeat.js');
  const { store } = await setup();
  const booked: any = await scheduleAutonomy(store, new Date(Date.now() + 3600_000).toISOString());
  assert.equal(booked.ok, true);
  assert.equal((await scheduleAutonomy(store)).ok, false, 'one window at a time');
  assert.equal((await scheduleAutonomy(store, '2020-01-01T00:00:00Z')).ok, false);
  const dispatched: { file: string; inputs: any }[] = [];
  const fake = (async (url: string, init?: any) => {
    if (init?.method === 'POST') { dispatched.push({ file: /workflows\/([\w.-]+)\//.exec(url)![1], inputs: JSON.parse(init.body).inputs }); return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify({ workflow_runs: [{ created_at: new Date(Date.now() - 3 * 3600_000).toISOString() }] }), { status: 200 });
  }) as any;
  await heartbeat(store, 'token', 'o/r', fake, false);
  assert.equal(dispatched.length, 0, 'nothing before the start time');
  // Move the window to have started 50 minutes ago, with the free AI allocation used up.
  const w: any = await autonomyWindow(store); w.start_at = new Date(Date.now() - 50 * 60_000).toISOString(); await store.setSystem('autonomy:window', JSON.stringify(w));
  await store.setSystem('cooldown:family:workers-ai', new Date(Date.now() + 3600_000).toISOString());
  await heartbeat(store, 'token', 'o/r', fake, false);
  assert.deepEqual(dispatched.map(d => d.file).sort(), ['autonomy-test.yml', MISSED_TARGET].sort(), 'inject and the missed job only; AI steps held');
  assert.equal(dispatched[0].inputs.phase, 'inject');
  let cur: any = await autonomyWindow(store);
  assert.match(cur.steps.experiment.result, /held/);
  assert.match(cur.missed.result, /detected and dispatched/);
  // Allocation resets: held steps go, the report waits for them.
  await store.setSystem('cooldown:family:workers-ai', new Date(Date.now() - 1000).toISOString());
  dispatched.length = 0;
  cur.start_at = new Date(Date.now() - 125 * 60_000).toISOString(); await store.setSystem('autonomy:window', JSON.stringify(cur));
  await heartbeat(store, 'token', 'o/r', fake, false);
  const files = dispatched.map(d => d.file);
  assert.ok(files.includes('compute-lab.yml') && files.includes('backup.yml') && files.filter(f => f === 'kernel.yml').length === 3);
  assert.ok(!dispatched.some(d => d.inputs?.phase === 'report'), 'report waits 45 minutes after the last AI step');
  assert.ok(dispatched.every(d => AUTONOMY_PLAN.some(s => s.file === d.file)), 'only workflows from the fixed plan');
  await closeAutonomy(store, 'test');
  assert.equal((await autonomyWindow(store))!.state, 'done');
  dispatched.length = 0;
  await heartbeat(store, 'token', 'o/r', fake, false);
  assert.equal(dispatched.length, 0, 'closed: normal scheduling only');
});

test('event-paced targeted window: independent steps at once, kernel left to the inject job, virtual clock for the missed job, checkpoints', async () => {
  const { heartbeat, scheduleAutonomy, closeAutonomy, autonomyWindow, recordAutonomyResults, MISSED_TARGET } = await import('../src/worker/heartbeat.js');
  const { store } = await setup();
  const dispatched: { file: string; inputs: any }[] = [];
  const fake = (async (url: string, init?: any) => {
    if (init?.method === 'POST') { dispatched.push({ file: /workflows\/([\w.-]+)\//.exec(url)![1], inputs: JSON.parse(init.body).inputs }); return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify({ workflow_runs: [{ created_at: new Date(Date.now() - 3 * 3600_000).toISOString() }] }), { status: 200 });
  }) as any;
  const booked: any = await scheduleAutonomy(store, undefined, { tests: [2, 3, 4, 5, 7], pace: 'event' });
  assert.equal(booked.ok, true); assert.deepEqual(booked.window.tests, [2, 3, 4, 5, 7]); assert.equal(booked.window.pace, 'event');
  await heartbeat(store, 'token', 'o/r', fake, false);
  const files = dispatched.map(d => d.file);
  // one tick: inject (which starts the kernel itself), the experiment, the missed-job recovery and the report; no backup (test 6 not selected)
  assert.deepEqual(files.sort(), ['autonomy-test.yml', 'autonomy-test.yml', 'compute-lab.yml', MISSED_TARGET].sort());
  assert.ok(!files.includes('kernel.yml') && !files.includes('backup.yml'));
  const inj = dispatched.find(d => d.inputs?.phase === 'inject')!;
  assert.equal(inj.inputs.tests, '2,3,4,5,7'); assert.equal(inj.inputs.pace, 'event');
  const w: any = await autonomyWindow(store);
  assert.match(w.missed.result, /detected and dispatched/, 'virtual clock: due at the window start, detected at once by the real check');
  // checkpoints: only the current window's selected tests, only with a full sha, and an assisted run never passes
  assert.equal((await recordAutonomyResults(store, { window: 'other', sha: 'a'.repeat(40), results: [] })).ok, false);
  assert.equal((await recordAutonomyResults(store, { window: w.id, sha: 'abc', results: [] })).ok, false);
  const r: any = await recordAutonomyResults(store, { window: w.id, sha: 'a'.repeat(40), assisted: true, results: [{ n: 2, pass: true }, { n: 6, pass: true }] });
  assert.equal(r.results[2].pass, false, 'assisted: not a pass'); assert.equal(r.results[6], undefined, 'test 6 did not run');
  const r2: any = await recordAutonomyResults(store, { window: w.id, sha: 'a'.repeat(40), results: [{ n: 4, pass: true }] });
  assert.equal(r2.results[4].pass, true);
  // an aborted window does not use up the day's allowance of targeted windows
  await closeAutonomy(store, 'aborted: test');
  for (let i = 0; i < 12; i++) { assert.equal((await scheduleAutonomy(store, undefined, { tests: [6], pace: 'event' })).ok, true, `targeted ${i}`); await closeAutonomy(store, 'done'); }
  assert.equal((await scheduleAutonomy(store, undefined, { tests: [6], pace: 'event' })).ok, false, 'twelve targeted windows a day');
});

test('kernel daily cap counts its own reasoning calls, not model benchmarking', async () => {
  const { engine, store } = await setup(() => JSON.stringify({ summary: 's', root_cause: 'r', test: 't', files: [{ path: 'src/util.ts', content: 'export const x = 1;\n' }] }));
  const { LIMITS } = await import('../src/kernel/constitution.js');
  const row = (role: string) => store.addCost({ mission_id: null, cycle: null, role, provider: 'p', model: 'm', tokens_in: 1, tokens_out: 1, usd: 0 } as any);
  for (let i = 0; i < LIMITS.kernelCallsPerDay; i++) await row('kernel:benchmark');
  const ok: any = await writePatch(engine, { kind: 'repair', goal: 'fix', files: [] });
  assert.equal(ok.ok, true, 'a benchmark sweep does not use up the repair allowance');
  for (let i = 0; i < LIMITS.kernelCallsPerDay; i++) await row('kernel:engineer');
  await assert.rejects(writePatch(engine, { kind: 'repair', goal: 'fix', files: [] }), /daily model-call limit/);
});

test('kernel calls neither use up nor are blocked by a mission cycle allowance', async () => {
  const { engine, store, m } = await setup(() => JSON.stringify({ summary: 's', root_cause: 'r', test: 't', files: [{ path: 'src/util.ts', content: 'export const x = 1;\n' }] }));
  const mm: any = (await store.missions())[0];
  for (let i = 0; i < mm.policy.budget.maxModelCallsPerCycle; i++) await store.addCost({ mission_id: mm.id, cycle: mm.cycle, role: 'protocol_researcher', provider: 'p', model: 'm', tokens_in: 1, tokens_out: 1, usd: 0 } as any);
  const ok: any = await writePatch(engine, { kind: 'repair', goal: 'fix', files: [] });
  assert.equal(ok.ok, true, 'the mission is at its cycle cap, the kernel still works');
  const rows = await store.db.all<any>(`SELECT mission_id FROM costs WHERE role LIKE 'kernel:%'`);
  assert.ok(rows.length >= 1 && rows.every(r => r.mission_id === null), 'kernel costs are booked to no mission');
  void m;
});

test('model JSON with stray backslashes from code (a regex like \\s) is still read, valid escapes untouched', async () => {
  const { parseJson } = await import('../src/agents/roles.js');
  const raw = '{"files":[{"path":"src/util.ts","content":"const re = /\\s+/g; const q = \\"x\\"; const b = \\\\n;"}]}';
  const r: any = parseJson(raw);
  assert.equal(r.files[0].content, 'const re = /\\s+/g; const q = "x"; const b = \\n;');
});

test('diff-based patches: exact edits applied to the current file; an edit that does not match is refused', async () => {
  let reply = '';
  const { engine } = await setup(() => reply);
  const file = { path: 'src/util.ts', content: "export const norm = (s: string) => s.toLowerCase();\nexport const two = 2;\n" };
  reply = JSON.stringify({ summary: 's', root_cause: 'r', test: 't', files: [{ path: 'src/util.ts', edits: [{ old: 's.toLowerCase()', new: "s.toLowerCase().replace(/ة/g, 'ه')" }] }] });
  const ok: any = await writePatch(engine, { kind: 'repair', goal: 'fix', files: [file] });
  assert.equal(ok.ok, true);
  assert.equal(ok.files[0].content, "export const norm = (s: string) => s.toLowerCase().replace(/ة/g, 'ه');\nexport const two = 2;\n");
  reply = JSON.stringify({ summary: 's', files: [{ path: 'src/util.ts', edits: [{ old: 'not in the file', new: 'x' }] }] });
  const bad: any = await writePatch(engine, { kind: 'repair', goal: 'fix', files: [file] });
  assert.equal(bad.ok, false); assert.match(bad.reason, /does not match exactly once/);
});

test('a mission at its cycle call cap continues in the next cycle instead of parking forever, at most once an hour', async () => {
  const { engine, store } = await setup(() => '{}');
  const mm: any = (await store.missions())[0];
  const c0 = mm.cycle;
  assert.equal(await engine.rollCycle(mm, 'cycle call cap 40 reached'), true);
  assert.equal((await store.mission(mm.id))!.cycle, c0 + 1, 'the counter moves to a new cycle');
  assert.equal(await engine.rollCycle(mm, 'cycle call cap 40 reached'), false, 'a second roll within the hour is refused (the stage parks)');
  assert.equal((await store.mission(mm.id))!.cycle, c0 + 1);
  const d = await store.list<any>('decisions', 'mission_id=?', [mm.id]);
  assert.ok(d.some(x => x.action === 'cycle allowance spent'), 'the decision is recorded');
});
