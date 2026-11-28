// Schedule heartbeat. GitHub's scheduled workflows are best-effort and on this repository they rarely start, so the
// engine's own 15-minute alarm (Cloudflare, reliable) checks once an hour that each scheduled workflow has run
// recently and dispatches it when it is overdue. It needs GH_DISPATCH_TOKEN: a fine-grained token limited to this
// one repository with "Actions: read and write" only, so it can start workflows that already exist on main and
// nothing else (it cannot change code, workflows, settings or secrets). Without the token it does nothing.
import type { Store } from '../store/store.js';
import { now, uid } from '../util.js';

/** Workflow file -> hours after which it is overdue (its schedule plus a margin). */
export const WATCHED: Record<string, number> = {
  'kernel.yml': 3.75, 'backup.yml': 26, 'health.yml': 26, 'compute-lab.yml': 26, 'evolution.yml': 26, 'prototypes.yml': 7, 'kernel-drill.yml': 7 * 24 + 6,
};

/** Runs on every 15-minute alarm: the test window (when one is open) every time, the overdue check once an hour. */
export async function heartbeat(store: Store, token: string | undefined, repo: string, fetchFn: typeof fetch = fetch, hourly = true, aiReady?: () => Promise<boolean>) {
  if (!token) return { enabled: false };
  const h = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'invention-os-heartbeat', 'x-github-api-version': '2022-11-28' };
  const dispatch = async (file: string, inputs?: Record<string, string>) => {
    const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${file}/dispatches`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'main', ...(inputs ? { inputs } : {}) }) });
    if (r.status !== 204) await store.setSystem('heartbeat:last_refusal', JSON.stringify({ at: now(), file, status: r.status, body: (await r.text().catch(() => '')).slice(0, 300) }));
    return r.status;
  };
  const lastRun = async (file: string) => { const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${file}/runs?per_page=1`, { headers: h }); if (!r.ok) throw new Error(`runs of ${file}: ${r.status}`); return ((await r.json()) as any).workflow_runs?.[0]?.created_at ?? null; };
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
  await store.setSystem('heartbeat:last', JSON.stringify({ at: now(), workflows: out }));
  return { enabled: true, workflows: out, autonomy };
}

// ---- Accelerated unattended autonomy test -------------------------------------------------------------------
// A two-hour window in which the engine's own alarm drives a fixed test schedule (below; it cannot be changed through
// the API, only the start time can be set) instead of GitHub's. The steps only START the system's normal workflows;
// detecting, diagnosing, repairing and proposing is left to them. Steps that need the free AI model are held while
// the free allocation is used up and released when it resets (nothing paid is ever used). After the final report
// the window closes by itself and normal scheduling (hourly heartbeat, normal thresholds) is back; a window that
// is somehow never closed expires 26 hours after it started.
export interface AutonomyStep { key: string; at: number; file: string; inputs?: Record<string, string>; ai?: boolean }
export const AUTONOMY_PLAN: AutonomyStep[] = [
  { key: 'inject', at: 0, file: 'autonomy-test.yml', inputs: { phase: 'inject' } },
  { key: 'experiment', at: 5, file: 'compute-lab.yml', inputs: { benchmark: 'tsp-euc2d-v1' }, ai: true },
  { key: 'kernel-1', at: 15, file: 'kernel.yml', inputs: { mode: 'watch,drill' }, ai: true },
  { key: 'kernel-evolve', at: 45, file: 'kernel.yml', inputs: { mode: 'watch,evolve' }, ai: true },
  { key: 'backup', at: 60, file: 'backup.yml' },
  { key: 'kernel-2', at: 75, file: 'kernel.yml', inputs: { mode: 'watch' } },
  { key: 'report', at: 120, file: 'autonomy-test.yml', inputs: { phase: 'report' } },
];
/** The missed-schedule drill: this workflow is due MISSED_DUE_MIN minutes into the window and nothing schedules it. */
export const MISSED_TARGET = 'missed-schedule-target.yml';
export const MISSED_DUE_MIN = 30;
const WINDOW_KEY = 'autonomy:window';
const MAX_WINDOW_H = 26;

export interface AutonomyWindow {
  id: string; start_at: string; state: 'scheduled' | 'running' | 'done'; created_at: string; closed_at?: string; close_reason?: string;
  steps: Record<string, { dispatched_at?: string; result?: string; held_since?: string; due_at?: string }>;
  missed?: { due_at: string; detected_at?: string; last_run_before?: string | null; result?: string };
}
export async function autonomyWindow(store: Store): Promise<AutonomyWindow | null> {
  try { return JSON.parse((await store.getSystem(WINDOW_KEY)) ?? 'null'); } catch { return null; }
}
/** Schedules a window. Refused while one is open or if one started less than 20 hours ago (bounded use of minutes). */
export async function scheduleAutonomy(store: Store, startAt?: string) {
  const cur = await autonomyWindow(store);
  if (cur && cur.state !== 'done') return { ok: false, reason: `a test window is already ${cur.state}`, window: cur };
  if (cur && !/^aborted/.test(cur.close_reason ?? '') && Date.now() - Date.parse(cur.start_at) < 20 * 3600_000) return { ok: false, reason: 'a test window started less than 20 hours ago', window: cur };
  const t = startAt ? Date.parse(startAt) : Date.now();
  if (!Number.isFinite(t) || t < Date.now() - 5 * 60_000 || t > Date.now() + 48 * 3600_000) return { ok: false, reason: 'start_at must be within the next 48 hours' };
  const w: AutonomyWindow = { id: uid('auto'), start_at: new Date(t).toISOString(), state: 'scheduled', created_at: now(), steps: {} };
  await store.setSystem(WINDOW_KEY, JSON.stringify(w));
  await store.insert('audit', { id: uid('aud'), actor: 'kernel', action: 'autonomy test scheduled', target: w.id, detail: { start_at: w.start_at }, created_at: now() } as any);
  return { ok: true, window: w };
}
export async function closeAutonomy(store: Store, reason: string) {
  const w = await autonomyWindow(store); if (!w || w.state === 'done') return { ok: true, window: w };
  w.state = 'done'; w.closed_at = now(); w.close_reason = reason.slice(0, 200);
  await store.setSystem(WINDOW_KEY, JSON.stringify(w));
  await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: 'autonomy test closed: normal scheduling restored', target: w.id, detail: { reason }, created_at: now() } as any);
  return { ok: true, window: w };
}
export const autonomyActive = (w: AutonomyWindow | null) => !!w && w.state !== 'done' && Date.now() >= Date.parse(w.start_at) - 15 * 60_000;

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
  for (const s of AUTONOMY_PLAN) {
    const st = (w.steps[s.key] ??= { due_at: iso(s.at) });
    if (st.dispatched_at || mins < s.at) continue;
    if (s.key === 'report') {
      // The report waits until every other step has started and the last AI step has had 45 minutes to finish.
      const others = AUTONOMY_PLAN.filter(x => x.key !== 'report');
      if (others.some(x => !w.steps[x.key]?.dispatched_at)) { st.held_since ??= now(); continue; }
      const lastAi = Math.max(...others.filter(x => x.ai).map(x => Date.parse(w.steps[x.key].dispatched_at!)));
      if (Date.now() - lastAi < 45 * 60_000) continue;
    } else if (s.ai && cooling) { st.held_since ??= now(); st.result = 'held: no free AI allowance left for this work, waits for the reset'; continue; }
    const code = await dispatch(s.file, s.inputs);
    st.dispatched_at = now(); st.result = code === 204 ? 'dispatched' : `dispatch refused (${code})`;
    await store.insert('audit', { id: uid('aud'), actor: 'heartbeat', action: `autonomy test step ${s.key}: ${st.result}`, target: s.file, detail: { window: w.id, inputs: s.inputs ?? {} }, created_at: now() } as any);
  }
  // Missed-schedule drill: the target was due at MISSED_DUE_MIN; if no run started after that, it was missed.
  w.missed ??= { due_at: iso(MISSED_DUE_MIN) };
  if (!w.missed.detected_at && mins >= MISSED_DUE_MIN + 5) {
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
