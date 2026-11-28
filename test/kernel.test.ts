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

test('repository automation: only three jobs can write code, and nothing merges or approves except Dependabot patches', async () => {
  const { readdirSync } = await import('node:fs');
  const dir = new URL('.github/workflows/', root);
  const writers: string[] = [];
  for (const f of readdirSync(dir)) {
    const y = readFileSync(new URL(f, dir), 'utf8');
    if (/contents: write/.test(y)) writers.push(f);
    assert.match(y, /^permissions:/m, `${f} must declare its permissions`);
    if (f !== 'security-patches.yml') assert.doesNotMatch(y, /pr merge|\/merge\b|pulls\/[^ ]*\/reviews -X POST|--approve/, `${f} must not merge or approve`);
  }
  assert.deepEqual(writers.sort(), ['kernel-drill.yml', 'kernel.yml', 'security-patches.yml']);
  const sp = readFileSync(new URL('security-patches.yml', dir), 'utf8');
  assert.match(sp, /pull_request\.user\.login == 'dependabot\[bot\]'/, 'auto-merge only for pull requests Dependabot opened');
  for (const f of ['publish.ts', 'watchdog.ts', 'guard.ts']) {
    const code = readFileSync(new URL(`scripts/kernel/${f}`, root), 'utf8');
    assert.doesNotMatch(code, /\/merge|\/reviews|APPROVE|refs\/heads\/main/, `${f} must not merge, approve or push to main`);
  }
});

test('schedule heartbeat: dispatches only overdue workflows, once per period, and does nothing without its token', async () => {
  const { heartbeat, WATCHED } = await import('../src/worker/heartbeat.js');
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
  const r: any = await heartbeat(store, 'token', 'o/r', fake);
  assert.ok(dispatched.includes('backup.yml'), 'overdue backup dispatched');
  assert.ok(!dispatched.includes('kernel.yml'), 'kernel ran an hour ago: left alone');
  assert.equal(dispatched.length, Object.keys(WATCHED).length - 1);
  dispatched.length = 0;
  await heartbeat(store, 'token', 'o/r', fake);
  assert.equal(dispatched.length, 0, 'no second dispatch within the same period');
  assert.ok((await store.list<any>('audit', "actor='heartbeat'")).length >= 1);
  assert.equal(r.enabled, true);
});
