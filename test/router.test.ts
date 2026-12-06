import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { allowance, circleciProvider, githubProvider, LEDGER_KEY, routeCompute, settleRuns, type Provider, type Workload } from '../src/compute/router.js';
import { machineAllowed, Security, ticketValid } from '../src/security/auth.js';

const schema = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');
const W: Workload = { kind: 'compute-lab', privacy: 'private', needs_sandbox: true, est_minutes: 60, inputs: { plan: '1', benchmark: '', origin: 'engine' } };
const fresh = async () => { const s = new Store(nodeSqlite()); await s.migrate(schema); return s; };
const res = (status: number, body: any) => new Response(status === 204 ? null : JSON.stringify(body), { status });

/** A fake CircleCI API: records pipeline triggers; workflow status is set by the test. */
function fakeCircle(state: { status: string; created?: string; stopped?: string | null }, calls: any[] = []) {
  return (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/me')) return res(200, { id: 'u' });
    if (url.includes('/pipeline') && init?.method === 'POST') return res(201, { id: 'pl-1', number: 7, state: 'created' });
    if (/\/pipeline\/pl-1\/workflow$/.test(url)) return res(200, { items: [{ status: state.status, created_at: state.created ?? new Date(Date.now() - 50 * 60_000).toISOString(), stopped_at: state.stopped ?? null }] });
    return res(404, {});
  }) as typeof fetch;
}

test('compute router: GitHub blocked, so the run goes to CircleCI with a short-lived ticket that is revoked when it settles', async () => {
  const store = await fresh();
  const calls: any[] = [], st = { status: 'running' as string, stopped: null as string | null };
  const gh = githubProvider({ token: 't', repo: 'o/r', fetchFn: (async () => res(500, {})) as any, blocked: async () => true });
  const cc = circleciProvider({ token: 'cc', project: 'gh/o/r', fetchFn: fakeCircle(st, calls) });
  const r = await routeCompute(store, [gh, cc], W);
  assert.equal(r.provider, 'circleci');
  assert.match(r.considered.find(c => c.id === 'github')!.reason, /not starting jobs/);
  const trigger = calls.find(c => c.init?.method === 'POST');
  const body = JSON.parse(trigger.init.body);
  assert.equal(body.parameters.run_lab, true);
  assert.match(body.parameters.ticket, /^[0-9a-f]{64}$/);
  // The ticket identifies as the narrow 'compute' scope only, and only the lab's own routes.
  const sec = new Security(store, { ADMIN_TOKEN: 'x'.repeat(40) });
  const who = await sec.identify(new Request('https://e/api/compute/queue', { headers: { authorization: `Bearer ${body.parameters.ticket}` } }));
  assert.deepEqual(who, { kind: 'machine', scope: 'compute' });
  assert.equal(machineAllowed('compute', 'GET', '/api/compute/queue'), true);
  assert.equal(machineAllowed('compute', 'POST', '/api/compute/exp_1/final'), true);
  for (const [m, p] of [['POST', '/api/missions'], ['GET', '/api/state'], ['POST', '/api/kernel/patch'], ['POST', '/api/security/policy'], ['GET', '/api/biolab/x']]) assert.equal(machineAllowed('compute', m, p), false, `${m} ${p}`);
  // No second batch while one is going.
  assert.match((await routeCompute(store, [gh, cc], W)).action, /still going on circleci/);
  // Finished: actual minutes recorded, ticket no longer valid.
  st.status = 'success'; st.stopped = new Date().toISOString();
  const l = await settleRuns(store, [gh, cc]);
  assert.equal(l.runs[0].status, 'success');
  assert.ok(l.runs[0].minutes! >= 49 && l.runs[0].minutes! <= 51);
  assert.equal(await ticketValid(store, body.parameters.ticket), false);
  assert.ok(!JSON.stringify(l).includes(body.parameters.ticket), 'the raw ticket is never stored');
});

test('compute router: free caps and monthly pacing keep every provider under 80% of its free allowance', async () => {
  const store = await fresh();
  const a = allowance(3000, new Date('2026-11-15T12:00:00Z'));
  assert.equal(a.cap, 2400); assert.equal(a.paced, 1200);
  const m = new Date().toISOString().slice(0, 7);
  const used = allowance(3000).cap - 30;   // 30 minutes short of the cap: a 60-minute run would pass it
  await store.setSystem(LEDGER_KEY, JSON.stringify({ month: m, runs: [{ provider: 'circleci', ref: 'old', at: new Date().toISOString(), status: 'success', minutes: used }] }));
  const cc = circleciProvider({ token: 'cc', project: 'gh/o/r', fetchFn: fakeCircle({ status: 'success' }) });
  const r = await routeCompute(store, [cc], W);
  assert.equal(r.provider, null);
  assert.match(r.considered[0].reason, /free cap reached/);
});

test('compute router: not set up, wrong privacy class, refused start and repeated failures are skipped', async () => {
  const store = await fresh();
  const none = circleciProvider({ project: 'gh/o/r', fetchFn: fakeCircle({ status: 'success' }) });
  assert.match((await routeCompute(store, [none], W)).considered[0].reason, /not set up/);
  const pub: Provider = { ...circleciProvider({ token: 'c', project: 'gh/o/r', fetchFn: fakeCircle({ status: 'success' }) }), id: 'public-only', privacy: ['public'] };
  assert.match((await routeCompute(store, [pub], W)).considered[0].reason, /may not receive private/);
  const refusing = circleciProvider({ token: 'cc', project: 'gh/o/r', fetchFn: (async (u: string) => u.endsWith('/me') ? res(200, {}) : res(403, { message: 'Permission denied' })) as any });
  const r1 = await routeCompute(store, [refusing], W), r2 = await routeCompute(store, [refusing], W);
  assert.match(r1.considered[0].reason, /start refused/);
  assert.equal(r2.provider, null);
  assert.match((await routeCompute(store, [refusing], W)).considered[0].reason, /two failures in a row/);
  // A refused start never leaves a usable ticket behind.
  const rows = await store.db.all<{ key: string; value: string }>("SELECT key, value FROM system WHERE key LIKE 'compute:ticket:%'");
  assert.ok(rows.length >= 1 && rows.every(x => JSON.parse(x.value).expires === '1970-01-01'));
});

test('CircleCI pipeline: nothing runs on a push, the sandbox is the same as on GitHub', () => {
  const cfg = readFileSync(new URL('../../.circleci/config.yml', import.meta.url), 'utf8');
  assert.match(cfg, /run_lab: \{ type: boolean, default: false \}/);
  assert.match(cfg, /when: << pipeline\.parameters\.run_lab >>/);
  assert.match(cfg, /resource_class: medium/);
  const sh = readFileSync(new URL('../../scripts/compute/lab-run.sh', import.meta.url), 'utf8');
  assert.match(sh, /sudo unshare --net -- sudo -u sbx env -i/);
  assert.match(sh, /FAIL: network reachable/);
});
