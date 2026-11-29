// Schedule heartbeat. GitHub's scheduled workflows are best-effort and on this repository they rarely start, so the
// engine's own 15-minute alarm (Cloudflare, reliable) checks once an hour that each scheduled workflow has run
// recently and dispatches it when it is overdue. It needs GH_DISPATCH_TOKEN: a fine-grained token limited to this
// one repository with "Actions: read and write" only, so it can start workflows that already exist on main and
// nothing else (it cannot change code, workflows, settings or secrets). Without the token it does nothing.
import type { Store } from '../store/store.js';
import { now, uid } from '../util.js';
import { computeWorkDue } from '../compute/compute.js';
import { circleciProvider, githubProvider, routeCompute, settleRuns, type Provider } from '../compute/router.js';

/** The unattended self-improvement experiment: 3 trials, the first from this time, at least 12 hours apart. */
export const IMPROVE_EXPERIMENT = { from: '2026-11-29T06:30:00Z', trials: 3, every_h: 6 };

/** Workflow file -> hours after which it is overdue (its schedule plus a margin). */
/** Hours between engine-started compute lab runs (free Actions minutes are shared with everything else). */
export const COMPUTE_EVERY_H = 2;
export const WATCHED: Record<string, number> = {
  'kernel.yml': 3.75, 'backup.yml': 26, 'health.yml': 26, 'compute-lab.yml': 26, 'evolution.yml': 26, 'prototypes.yml': 7, 'kernel-drill.yml': 7 * 24 + 6,
};

/** Runs on every 15-minute alarm: the test window (when one is open) every time, the overdue check once an hour. */
export interface ComputeOpts { circleciToken?: string; circleciProject?: string }
/** The compute providers, in the router's order of preference when their free allowance left is equal. */
export function computeProviders(store: Store, token: string | undefined, repo: string, fetchFn: typeof fetch, blocked: () => Promise<boolean>, opts: ComputeOpts = {}): Provider[] {
  return [
    githubProvider({ token, repo, fetchFn, blocked }),
    circleciProvider({ token: opts.circleciToken, project: opts.circleciProject ?? `gh/${repo}`, fetchFn }),
  ];
}

export async function heartbeat(store: Store, token: string | undefined, repo: string, fetchFn: typeof fetch = fetch, hourly = true, aiReady?: () => Promise<boolean>, opts: ComputeOpts = {}) {
  if (!token) return { enabled: false };
  const h = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'invention-os-heartbeat', 'x-github-api-version': '2022-11-28' };
  const dispatch = async (file: string, inputs?: Record<string, string>) => {
    const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'main', ...(inputs ? { inputs } : {}) }) });
    if (r.status !== 204) await store.setSystem('heartbeat:last_refusal', JSON.stringify({ at: now(), file, status: r.status, body: (await r.text().catch(() => '')).slice(0, 300) }));
    return r.status;
  };
  const lastRun = async (file: string) => { const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${file}/runs?per_page=1`, { headers: h }); if (!r.ok) throw new Error(`runs of ${file}: ${r.status}`); return ((await r.json()) as any).workflow_runs?.[0]?.created_at ?? null; };
  // GitHub refuses to start jobs when the account's free Actions minutes are used up (the job fails with no steps).
  // Trials and research runs are then held, so a trial is not spent on a run that never starts.
  const actionsBlocked = async () => {
    const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/runs?per_page=1&status=completed`, { headers: h }); if (!r.ok) return false;
    const run = ((await r.json()) as any).workflow_runs?.[0]; if (!run || run.conclusion !== 'failure') return false;
    const j = await fetchFn(`https://api.github.com/repos/${repo}/actions/runs/${run.id}/jobs`, { headers: h }); if (!j.ok) return false;
    const jobs = ((await j.json()) as any).jobs ?? [];
    return jobs.length > 0 && jobs.every((x: any) => !(x.steps ?? []).length);
  };
  const autonomy = await autonomyTick(store, dispatch, lastRun, aiReady).catch(e => ({ error: (e as Error).message.slice(0, 200) }));
  if (!hourly) return { enabled: true, autonomy };
  const out: { workflow: string; last_run: string | null; action: string }[] = [];
  for (const [file, hours] of Object.entries(WATCHED)) {
    try {
      const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${file}/runs?per_page=1`, { headers: h });
      if (!r.ok) { out.push({ workflow: file, last_run: null, action: `could not read runs (${r.status}: ${(await r.text()).slice(0, 160)})` }); continue; }
      const last = ((await r.json()) as any).workflow_runs?.[0]?.created_at ?? null;
      const age = last ? (Date.now() - Date.parse(last)) / 3600_000 : Infinity;
      const prev = await store.getSystem(`heartbeat:${file}`);
      const recentlyDispatched = prev && (Date.now() - Date.parse(prev)) / 3600_000 < hours;   // at most once per period
      if (age <= hours || recentlyDispatched) { out.push({ workflow: file, last_run: last, action: 'on time' }); continue; }
      const d = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'main' }) });
      await store.setSystem(`heartbeat:${file}`, now());
      const action = d.status === 204 ? `dispatched (last run ${last ?? 'never'})` : `dispatch refused (${d.status})`;
      await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: `workflow ${action}`, target: file, detail: { last_run: last, overdue_after_hours: hours }, created_at: now() } as any);
      out.push({ workflow: file, last_run: last, action });
    } catch (e) { out.push({ workflow: file, last_run: null, action: `error: ${(e as Error).message.slice(0, 120)}` }); }
  }
  // Certification autopilot, driven from Cloudflare (GitHub's own cron is delayed or dropped under load: the first
  // 20:23 UTC run of 2026-11-28 never started). Every two hours, when no test window is open, it asks the autonomy
  // test to book the tests that still need a valid pass (tests=auto); the selector's retry policy decides which.
  let autopilot = 'not due';
  try {
    const w = await autonomyWindow(store), prev = await store.getSystem('heartbeat:autopilot');
    if (w && w.state !== 'done') autopilot = 'a test window is open';
    else if (!prev) { await store.setSystem('heartbeat:autopilot', now()); autopilot = 'started: first booking in two hours'; }
    else if (Date.now() - Date.parse(prev) < 110 * 60_000) autopilot = 'booked less than two hours ago';
    else {
      const code = await dispatch('autonomy-test.yml', { phase: 'schedule', tests: 'auto', pace: 'event' });
      await store.setSystem('heartbeat:autopilot', now());
      autopilot = code === 204 ? 'dispatched' : `dispatch refused (${code})`;
      await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: `autonomy test autopilot: ${autopilot}`, target: 'autonomy-test.yml', detail: { tests: 'auto', pace: 'event' }, created_at: now() } as any);
    }
  } catch (e) { autopilot = `error: ${(e as Error).message.slice(0, 120)}`; }
  // Unattended self-improvement experiment (approved by the owner 2026-11-29): the engine itself starts each trial,
  // a kernel run in "improve" mode; nobody chooses or writes the change. Trials are spaced so the free model and
  // evaluation allowances recover in between, and never start while an autonomy test window is open.
  let improve = 'not due';
  try {
    const trials = JSON.parse((await store.getSystem('improve:trials')) ?? '[]') as { n: number; at: string; status: number }[];
    const w = await autonomyWindow(store), last = trials[trials.length - 1];
    if (Date.now() < Date.parse(IMPROVE_EXPERIMENT.from)) improve = 'not started';
    else if (trials.length >= IMPROVE_EXPERIMENT.trials) improve = `all ${IMPROVE_EXPERIMENT.trials} trials started`;
    else if (w && w.state !== 'done') improve = 'a test window is open';
    else if (await actionsBlocked()) improve = 'held: GitHub is not starting jobs (free Actions minutes used up); the trial waits';
    else if (last && Date.now() - Date.parse(last.at) < IMPROVE_EXPERIMENT.every_h * 3600_000) improve = `trial ${last.n} started less than ${IMPROVE_EXPERIMENT.every_h} hours ago`;
    else {
      const n = trials.length + 1;
      const code = await dispatch('kernel.yml', { mode: 'watch,improve' });
      await store.setSystem('improve:trials', JSON.stringify([...trials, { n, at: now(), status: code }]));
      improve = code === 204 ? `trial ${n} dispatched` : `trial ${n} dispatch refused (${code})`;
      await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: `self-improvement ${improve}`, target: 'kernel.yml', detail: { mode: 'watch,improve', trial: n }, created_at: now() } as any);
    }
  } catch (e) { improve = `error: ${(e as Error).message.slice(0, 120)}`; }
  // Research driver: the engine starts its own compute lab runner when it has experiments to plan or run, so
  // research continues with nobody watching. At most once every COMPUTE_EVERY_H hours, never while a test window
  // is open or a run is still going, and the runner's budget gate treats these runs like scheduled ones.
  let research = 'not due';
  try {
    const w = await autonomyWindow(store), prev = await store.getSystem('heartbeat:compute');
    const why = await computeWorkDue(store);
    // Settle finished runs on every hourly beat (actual minutes, ticket revoked), even when nothing new starts.
    const providers = computeProviders(store, token, repo, fetchFn, actionsBlocked, opts);
    await settleRuns(store, providers).catch(() => null);
    if (!why) research = 'nothing to run';
    else if (w && w.state !== 'done') research = `${why}; waits: a test window is open`;
    else if (prev && Date.now() - Date.parse(prev) < COMPUTE_EVERY_H * 3600_000) research = `${why}; started one less than ${COMPUTE_EVERY_H} h ago`;
    else {
      const r = await routeCompute(store, providers, { kind: 'compute-lab', privacy: 'private', needs_sandbox: true, est_minutes: 60, inputs: { plan: '1', benchmark: '', origin: 'engine' } });
      if (r.provider) await store.setSystem('heartbeat:compute', now());
      research = `${why}; ${r.action}${r.provider ? '' : ` (${r.considered.map(c => `${c.id}: ${c.reason}`).join('; ')})`}`;
      if (!r.provider) await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: `compute lab: ${research}`.slice(0, 400), target: 'compute-router', detail: { reason: why, considered: r.considered }, created_at: now() } as any);
    }
  } catch (e) { research = `error: ${(e as Error).message.slice(0, 120)}`; }
  await store.setSystem('heartbeat:last', JSON.stringify({ at: now(), workflows: out, autopilot, improve, research }));
  return { enabled: true, workflows: out, autonomy, autopilot, improve, research };
}

// ---- Accelerated unattended autonomy test -------------------------------------------------------------------
// A two-hour window in which the engine's own alarm drives a fixed test schedule (below; it cannot be changed through
// the API, only the start time can be set) instead of GitHub's. The steps only START the system's normal workflows;
// detecting, diagnosing, repairing and proposing is left to them. Steps that need the free AI model are held while
// the free allocation is used up and released when it resets (nothing paid is ever used). After the final report
// the window closes by itself and normal scheduling (hourly heartbeat, normal thresholds) is back; a window that
// is somehow never closed expires 26 hours after it started.
/** `tests`: which of the seven graded tests a step serves; a targeted window runs only the steps its tests need. */
export interface AutonomyStep { key: string; at: number; file: string; inputs?: Record<string, string>; ai?: boolean; tests: number[] }
export const AUTONOMY_PLAN: AutonomyStep[] = [
  { key: 'inject', at: 0, file: 'autonomy-test.yml', inputs: { phase: 'inject' }, tests: [1, 2, 3] },
  { key: 'experiment', at: 5, file: 'compute-lab.yml', inputs: { benchmark: 'tsp-euc2d-v1' }, ai: true, tests: [4] },
  { key: 'kernel-1', at: 15, file: 'kernel.yml', inputs: { mode: 'watch,drill' }, ai: true, tests: [1, 2, 3] },
  { key: 'kernel-evolve', at: 45, file: 'kernel.yml', inputs: { mode: 'watch,evolve' }, ai: true, tests: [5] },
  { key: 'backup', at: 60, file: 'backup.yml', tests: [6] },
  { key: 'kernel-2', at: 75, file: 'kernel.yml', inputs: { mode: 'watch' }, tests: [1] },
  { key: 'report', at: 120, file: 'autonomy-test.yml', inputs: { phase: 'report' }, tests: [] },
];
/** Event pace: one kernel run (started by the inject job when its faults exist) covers repair, the patch PR and the
 *  weakness finder, so the plan has no kernel steps of its own. */
export const EVENT_PLAN: AutonomyStep[] = AUTONOMY_PLAN.filter(s => !s.key.startsWith('kernel')).map(s => s.key === 'inject' ? { ...s, tests: [1, 2, 3, 5] } : { ...s, at: 0 });
/** The missed-schedule drill: this workflow is due MISSED_DUE_MIN minutes into the window and nothing schedules it. */
export const MISSED_TARGET = 'missed-schedule-target.yml';
export const MISSED_DUE_MIN = 30;
const WINDOW_KEY = 'autonomy:window';
const MAX_WINDOW_H = 26;

export interface AutonomyWindow {
  id: string; start_at: string; state: 'scheduled' | 'running' | 'done'; created_at: string; closed_at?: string; close_reason?: string;
  /** Graded tests in this window (all seven for the endurance test) and the pace: 'fast' compresses every interval 4x. */
  tests?: number[]; pace?: Pace; prev_start?: string;
  steps: Record<string, { dispatched_at?: string; result?: string; held_since?: string; due_at?: string }>;
  missed?: { due_at: string; detected_at?: string; last_run_before?: string | null; result?: string };
}
export async function autonomyWindow(store: Store): Promise<AutonomyWindow | null> {
  try { return JSON.parse((await store.getSystem(WINDOW_KEY)) ?? 'null'); } catch { return null; }
}
/** Schedules a window. Refused while one is open or if one started less than 20 hours ago (bounded use of minutes). */
export const ALL_TESTS = [1, 2, 3, 4, 5, 6, 7];
/** standard: the real-time two-hour endurance schedule (final certification). fast: every interval compressed 4x.
 *  event: functional verification. Every independent step starts at once and each dependent step starts when the
 *  one it needs has finished (the inject job starts the kernel run itself once its faults exist). The missed-job
 *  drill runs on a virtual clock: the target counts as due at the window start, so the real detection logic is
 *  checked without waiting 30 minutes. Executions, model calls, checks and grading are the same in every pace. */
export type Pace = 'standard' | 'fast' | 'event';
const PACES: Pace[] = ['standard', 'fast', 'event'];
const isFull = (w: AutonomyWindow) => (w.pace ?? 'standard') === 'standard' && (w.tests ?? ALL_TESTS).length === ALL_TESTS.length;
/** Schedules a window. One open window at a time; a full two-hour endurance window at most once per 20 hours;
 *  targeted or fast windows (the incremental stages before it) at most 12 per day (about 10 Actions minutes each, inside the free 2,000 a month). */
export async function scheduleAutonomy(store: Store, startAt?: string, opts: { tests?: number[]; pace?: Pace } = {}) {
  const cur = await autonomyWindow(store);
  if (cur && cur.state !== 'done') return { ok: false, reason: `a test window is already ${cur.state}`, window: cur };
  const tests = [...new Set((opts.tests ?? ALL_TESTS).filter(t => ALL_TESTS.includes(t)))].sort();
  if (!tests.length) return { ok: false, reason: 'no valid test selected (1 to 7)' };
  const pace: Pace = PACES.includes(opts.pace as Pace) ? opts.pace! : 'standard';
  const w: AutonomyWindow = { id: uid('auto'), start_at: '', state: 'scheduled', created_at: now(), steps: {}, tests, pace, prev_start: cur?.start_at };
  const recent = (JSON.parse((await store.getSystem('autonomy:history')) ?? '[]') as { at: string; full: boolean; aborted?: boolean }[]).filter(h => Date.now() - Date.parse(h.at) < 24 * 3600_000);
  if (isFull(w) && recent.some(h => h.full && !h.aborted && Date.now() - Date.parse(h.at) < 20 * 3600_000)) return { ok: false, reason: 'a full endurance window started less than 20 hours ago', window: cur };
  if (!isFull(w) && recent.filter(h => !h.full && !h.aborted).length >= 12) return { ok: false, reason: 'twelve targeted windows already today', window: cur };
  const t = startAt ? Date.parse(startAt) : Date.now();
  if (!Number.isFinite(t) || t < Date.now() - 5 * 60_000 || t > Date.now() + 48 * 3600_000) return { ok: false, reason: 'start_at must be within the next 48 hours' };
  w.start_at = new Date(t).toISOString();
  await store.setSystem(WINDOW_KEY, JSON.stringify(w));
  await store.setSystem('autonomy:history', JSON.stringify([...recent, { at: w.start_at, full: isFull(w) }].slice(-20)));
  await store.insert('audit', { id: uid('aud'), actor: 'kernel', action: 'autonomy test scheduled', target: w.id, detail: { start_at: w.start_at, tests, pace }, created_at: now() } as any);
  return { ok: true, window: w };
}
export async function closeAutonomy(store: Store, reason: string) {
  const w = await autonomyWindow(store); if (!w || w.state === 'done') return { ok: true, window: w };
  w.state = 'done'; w.closed_at = now(); w.close_reason = reason.slice(0, 200);
  await store.setSystem(WINDOW_KEY, JSON.stringify(w));
  if (/^aborted/.test(w.close_reason)) {   // an aborted window (harness fault) does not use up the day's allowance
    const h = JSON.parse((await store.getSystem('autonomy:history')) ?? '[]') as { at: string; aborted?: boolean }[];
    await store.setSystem('autonomy:history', JSON.stringify(h.map(x => x.at === w.start_at ? { ...x, aborted: true } : x)));
  }
  await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: 'autonomy test closed: normal scheduling restored', target: w.id, detail: { reason }, created_at: now() } as any);
  return { ok: true, window: w };
}
/** Checkpoints: the latest graded result of each test, with the commit it was graded on. The report writes them;
 *  the next targeted run reuses a pass only while none of that test's dependencies changed since (test-deps.json),
 *  and reruns every failed, missing or invalidated test. Only the grader's results are stored, never a claim. */
/** Failure classes: resource = a free quota, rate or size limit (retried with backoff, no code change needed);
 *  capability = the system did the task wrongly; harness = the test machinery itself failed. `fails` counts
 *  consecutive failures; a pass resets it. */
export type FailureClass = 'resource' | 'capability' | 'harness';
export interface TestResult { pass: boolean; at: string; sha: string; window: string; url: string; pace: Pace; assisted: boolean; summary: string; class?: FailureClass; fails?: number }
export async function recordAutonomyResults(store: Store, body: any) {
  const w = await autonomyWindow(store);
  if (!w || body.window !== w.id || !/^[0-9a-f]{40}$/.test(String(body.sha ?? ''))) return { ok: false, reason: 'results must name the current window and a full commit sha' };
  const cur = JSON.parse((await store.getSystem('autonomy:results')) ?? '{}') as Record<string, TestResult>;
  for (const r of (Array.isArray(body.results) ? body.results : []).slice(0, 7)) {
    const n = Number(r.n); if (!(w.tests ?? ALL_TESTS).includes(n)) continue;   // only tests this window actually ran
    const pass = r.pass === true && body.assisted !== true, prev = cur[n];
    const cls: FailureClass | undefined = pass || body.assisted === true ? undefined : (['resource', 'capability', 'harness'] as const).find(c => c === r.class) ?? 'capability';
    const fails = pass || body.assisted === true ? 0 : (prev && !prev.pass && !prev.assisted ? (prev.fails ?? 1) : 0) + 1;
    cur[n] = { pass, at: now(), sha: body.sha, window: w.id, url: String(body.url ?? '').slice(0, 300), pace: w.pace ?? 'standard', assisted: body.assisted === true, summary: String(r.summary ?? '').slice(0, 400), class: cls, fails };
  }
  await store.setSystem('autonomy:results', JSON.stringify(cur));
  return { ok: true, results: cur };
}
/** What the autopilot decided for each test at its last booking (shown on the dashboard), and the certification. */
export async function recordAutonomyNotice(store: Store, body: any) {
  if (body.action === 'selection') {
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 7).map((x: any) => ({ n: Number(x.n), run: x.run === true, state: String(x.state ?? '').slice(0, 20), reason: String(x.reason ?? '').slice(0, 300) }));
    await store.setSystem('autonomy:selection', JSON.stringify({ at: now(), sha: String(body.sha ?? '').slice(0, 40), items }));
    return { ok: true };
  }
  // Certification is accepted only when every test's stored result is an unattended pass on record.
  const res = JSON.parse((await store.getSystem('autonomy:results')) ?? '{}') as Record<string, TestResult>;
  if (!ALL_TESTS.every(n => res[n]?.pass && !res[n].assisted)) return { ok: false, reason: 'not every test has an unattended pass on record' };
  const c = { at: now(), tag: String(body.tag ?? '').slice(0, 80), sha: String(body.sha ?? '').slice(0, 40), url: String(body.url ?? '').slice(0, 300) };
  await store.setSystem('autonomy:certified', JSON.stringify(c));
  await store.insert('audit', { id: uid('aud'), actor: 'kernel', action: 'functional certification: all seven tests passed unattended', target: c.tag, detail: c, created_at: now() } as any);
  return { ok: true, certified: c };
}
export const autonomyActive = (w: AutonomyWindow | null) => !!w && w.state !== 'done' && Date.now() >= Date.parse(w.start_at) - 15 * 60_000;
/** Minutes between alarms: 3 while a fast window is open, otherwise the normal 15 (event pace needs no ticks). */
export async function alarmMinutes(store: Store) {
  const w = await autonomyWindow(store);
  if (autonomyActive(w) && w!.pace === 'fast') return 3;
  return (await researchDue(store)) ? 5 : 15;
}
/** True when an active mission has research work due now: the alarm then comes every 5 minutes instead of 15. */
export async function researchDue(store: Store) {
  const r = await store.db.all<{ n: number }>(`SELECT COUNT(*) AS n FROM events e JOIN missions m ON m.id = e.mission_id WHERE e.status='pending' AND e.run_after <= ? AND m.status='active'`, [new Date().toISOString()]);
  return Number(r[0]?.n ?? 0) > 0;
}

async function aiCoolingDown(store: Store) {
  const v = await store.getSystem('cooldown:family:workers-ai');
  if (!v) return false;
  const until = Date.parse(/^\d{4}-/.test(v) ? v : (() => { try { return JSON.parse(v).until; } catch { return v; } })());
  return Number.isFinite(until) && until > Date.now();
}

/** One step of the test schedule; runs on every 15-minute alarm while a window is open. */
async function autonomyTick(store: Store, dispatch: (file: string, inputs?: Record<string, string>) => Promise<number>, lastRun: (file: string) => Promise<string | null>, aiReady?: () => Promise<boolean>) {
  const w = await autonomyWindow(store);
  if (!w || w.state === 'done') return null;
  const start = Date.parse(w.start_at), mins = (Date.now() - start) / 60_000;
  if (mins < 0) return { state: w.state, starts_in_minutes: Math.round(-mins) };
  if (mins > MAX_WINDOW_H * 60) return (await closeAutonomy(store, `expired after ${MAX_WINDOW_H} hours`)).window;
  w.state = 'running';
  // AI steps wait only when no approved provider can do research and code work right now (never a paid one).
  const cooling = aiReady ? !(await aiReady()) : await aiCoolingDown(store);
  const iso = (m: number) => new Date(start + m * 60_000).toISOString();
  const k = w.pace === 'event' ? 0 : w.pace === 'fast' ? 0.25 : 1, tests = w.tests ?? ALL_TESTS;
  const plan = (w.pace === 'event' ? EVENT_PLAN : AUTONOMY_PLAN).filter(x => x.key === 'report' || x.tests.some(t => tests.includes(t)));
  for (const s of plan) {
    const st = (w.steps[s.key] ??= { due_at: iso(s.at * k) });
    if (st.dispatched_at || mins < s.at * k) continue;
    if (s.key === 'report') {
      // The report waits until every other step has started and the last AI step has had 45 minutes to finish.
      const others = plan.filter(x => x.key !== 'report');
      if (others.some(x => !w.steps[x.key]?.dispatched_at)) { st.held_since ??= now(); continue; }
      const lastAi = Math.max(0, ...others.filter(x => x.ai).map(x => Date.parse(w.steps[x.key].dispatched_at!)));
      if (Date.now() - lastAi < 45 * k * 60_000) continue;   // the report also waits for running jobs itself (event pace: only that)
    } else if (s.ai && cooling) { st.held_since ??= now(); st.result = 'held: no free AI allowance left for this work, waits for the reset'; continue; }
    const code = await dispatch(s.file, s.key === 'inject' ? { ...s.inputs, tests: tests.join(','), pace: w.pace ?? 'standard' } : s.inputs);
    st.dispatched_at = now(); st.result = code === 204 ? 'dispatched' : `dispatch refused (${code})`;
    await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: `autonomy test step ${s.key}: ${st.result}`, target: s.file, detail: { window: w.id, inputs: s.inputs ?? {} }, created_at: now() } as any);
  }
  // Missed-schedule drill: the target was due at MISSED_DUE_MIN; if no run started after that, it was missed.
  if (tests.includes(7)) w.missed ??= { due_at: iso(MISSED_DUE_MIN * k) };
  if (w.missed && !w.missed.detected_at && mins >= (MISSED_DUE_MIN + 5) * k) {
    const last = await lastRun(MISSED_TARGET);
    if (!last || Date.parse(last) < Date.parse(w.missed.due_at)) {
      const code = await dispatch(MISSED_TARGET, { reason: `missed: due ${w.missed.due_at}, last run ${last ?? 'never'}` });
      w.missed = { ...w.missed, detected_at: now(), last_run_before: last, result: code === 204 ? 'missed run detected and dispatched' : `dispatch refused (${code})` };
      await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: `missed scheduled run detected: ${w.missed.result}`, target: MISSED_TARGET, detail: { window: w.id, due_at: w.missed.due_at, last_run: last }, created_at: now() } as any);
    } else w.missed = { ...w.missed, detected_at: now(), last_run_before: last, result: 'ran on time: nothing to recover' };
  }
  await store.setSystem(WINDOW_KEY, JSON.stringify(w));
  return w;
}
