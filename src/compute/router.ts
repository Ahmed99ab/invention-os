// Universal compute router. The engine's compute lab can run on more than one free provider, so research does not
// stop when one of them is out of free quota or not starting jobs. Each provider adapter says whether it is set up,
// whether it can take this workload (privacy, sandbox needs), how much of its free allowance is left this month and
// whether a run is still going. The router picks the first eligible provider with the most free allowance left,
// starts one batched run (a run works through the whole compute queue) and records what it used.
//
// Zero spending is enforced twice: only free plans that cannot bill are integrated (CircleCI Free has no card and
// stops jobs when credits run out), and the router itself stops each provider at CAP_FRACTION of its free allowance,
// paced over the month so the allowance is never used up early.
import type { Store } from '../store/store.js';
import { now, uid } from '../util.js';
import { sha256hex } from '../security/auth.js';

export type Privacy = 'private' | 'public';
export interface Workload { kind: 'compute-lab'; privacy: Privacy; needs_sandbox: boolean; est_minutes: number; inputs: Record<string, string> }
export interface RunRecord { provider: string; ref: string; at: string; status: 'started' | 'success' | 'failed' | 'error'; minutes?: number; url?: string; detail?: string }
export interface Started { ok: boolean; ref?: string; url?: string; detail: string }
export interface Settled { done: boolean; ok: boolean; minutes: number; detail?: string }
export interface Provider {
  id: string;
  privacy: Privacy[];              // workloads it may receive: a private provider runs the private repo's code
  sandbox: boolean;                // root and network namespaces available for the no-network sandbox
  free_minutes_month: number;      // the provider's free allowance, in minutes of the size the lab uses
  configured: boolean;
  blocked(): Promise<string | null>;   // the provider's own refusal (e.g. GitHub not starting jobs)
  start(w: Workload, ticket: string | null): Promise<Started>;
  settle(r: RunRecord): Promise<Settled | null>;   // null: unknown (keep the record as is)
  needs_ticket: boolean;           // outside runners get a short-lived engine ticket instead of a stored credential
}

export const CAP_FRACTION = 0.8;
export const LEDGER_KEY = 'compute:ledger';
import { TICKET_PREFIX } from '../security/auth.js';
export const TICKET_HOURS = 3;

interface Ledger { month: string; runs: RunRecord[] }
const month = (d = new Date()) => d.toISOString().slice(0, 7);
async function ledger(store: Store): Promise<Ledger> {
  const l = JSON.parse((await store.getSystem(LEDGER_KEY)) ?? 'null') as Ledger | null;
  const m = month();
  // Keep last month's unfinished runs so they still settle; finished ones are dropped at the month change.
  if (!l) return { month: m, runs: [] };
  if (l.month !== m) return { month: m, runs: l.runs.filter(r => r.status === 'started') };
  return l;
}
const save = (store: Store, l: Ledger) => store.setSystem(LEDGER_KEY, JSON.stringify({ month: l.month, runs: l.runs.slice(-200) }));

export function usedMinutes(l: Ledger, id: string, est: number) {
  return l.runs.filter(r => r.provider === id && r.at.startsWith(l.month)).reduce((s, r) => s + (r.minutes ?? (r.status === 'started' ? est : 0)), 0);
}
/** Paced cap: by day d of an n-day month at most cap*d/n minutes may be used (at least one run's worth). */
export function allowance(free: number, d = new Date()) {
  const cap = free * CAP_FRACTION;
  const days = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return { cap, paced: cap * d.getUTCDate() / days };
}

// ---- Short-lived tickets for outside runners ----
// A random 256-bit ticket, stored only as its hash, valid for TICKET_HOURS and only for the compute lab's routes.
// It is revoked as soon as the run settles, so no long-lived engine credential is stored at any provider.
export async function mintTicket(store: Store, provider: string) {
  const raw = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  const hash = await sha256hex(raw);
  await store.setSystem(TICKET_PREFIX + hash, JSON.stringify({ provider, expires: new Date(Date.now() + TICKET_HOURS * 3600_000).toISOString() }));
  return { raw, hash };
}
export const revokeTicket = (store: Store, hash: string) => store.setSystem(TICKET_PREFIX + hash, JSON.stringify({ revoked: now(), expires: '1970-01-01' }));

/** Settles finished runs (actual minutes, revoke tickets). Returns the ledger. */
export async function settleRuns(store: Store, providers: Provider[], est = 60) {
  const l = await ledger(store);
  for (const r of l.runs.filter(x => x.status === 'started')) {
    const p = providers.find(x => x.id === r.provider);
    const age = (Date.now() - Date.parse(r.at)) / 60_000;
    const s = p ? await p.settle(r).catch(() => null) : null;
    if (s?.done) { r.status = s.ok ? 'success' : 'failed'; r.minutes = Math.max(1, Math.ceil(s.minutes)); r.detail = s.detail; }
    else if (age > TICKET_HOURS * 60 + 30) { r.status = 'error'; r.minutes = r.minutes ?? est; r.detail = 'no result after the ticket expired'; }
    if (r.status !== 'started' && (r as any).ticket) { await revokeTicket(store, (r as any).ticket); delete (r as any).ticket; }
  }
  await save(store, l);
  return l;
}

export interface RouteResult { provider: string | null; action: string; considered: { id: string; reason: string }[] }

/**
 * Picks a provider for the workload and starts it. A provider is skipped when it is not set up, may not receive the
 * workload's privacy class, lacks the sandbox, would pass its paced free cap, refuses jobs, had two failures in a row
 * in the last 6 hours, or still has a run going (no provider runs two compute lab batches at once).
 */
export async function routeCompute(store: Store, providers: Provider[], w: Workload): Promise<RouteResult> {
  const l = await settleRuns(store, providers, w.est_minutes);
  const considered: { id: string; reason: string }[] = [];
  const running = l.runs.filter(r => r.status === 'started');
  if (running.length) return { provider: null, action: `a run is still going on ${running.map(r => r.provider).join(', ')}`, considered };
  const ok: { p: Provider; left: number }[] = [];
  for (const p of providers) {
    const why = await (async () => {
      if (!p.configured) return 'not set up';
      if (!p.privacy.includes(w.privacy)) return `may not receive ${w.privacy} workloads`;
      if (w.needs_sandbox && !p.sandbox) return 'no sandbox';
      const used = usedMinutes(l, p.id, w.est_minutes), a = allowance(p.free_minutes_month);
      if (used + w.est_minutes > a.cap) return `free cap reached (${Math.round(used)} of ${Math.round(a.cap)} min this month)`;
      if (used + w.est_minutes > Math.max(a.paced, w.est_minutes)) return `paced: ${Math.round(used)} min used, ${Math.round(a.paced)} allowed so far this month`;
      const mine = l.runs.filter(r => r.provider === p.id && r.status !== 'started').slice(-2);
      if (mine.length === 2 && mine.every(r => r.status !== 'success') && Date.now() - Date.parse(mine[1].at) < 6 * 3600_000) return 'two failures in a row; cooling down 6 h';
      const b = await p.blocked().catch(e => `unreachable: ${(e as Error).message.slice(0, 80)}`);
      if (b) return b;
      ok.push({ p, left: a.cap - used });
      return 'eligible';
    })();
    considered.push({ id: p.id, reason: why });
  }
  ok.sort((a, b) => b.left - a.left);
  for (const { p } of ok) {
    const t = p.needs_ticket ? await mintTicket(store, p.id) : null;
    const s = await p.start(w, t?.raw ?? null).catch(e => ({ ok: false, detail: (e as Error).message.slice(0, 160) }) as Started);
    if (!s.ok) {
      if (t) await revokeTicket(store, t.hash);
      considered.find(c => c.id === p.id)!.reason = `start refused: ${s.detail}`;
      l.runs.push({ provider: p.id, ref: '', at: now(), status: 'error', minutes: 0, detail: s.detail });
      continue;
    }
    l.runs.push({ provider: p.id, ref: s.ref ?? '', at: now(), status: 'started', url: s.url, ...(t ? { ticket: t.hash } : {}) } as RunRecord);
    await save(store, l);
    await store.insert('audit', { id: uid('aud'), actor: 'compute-router', action: `compute lab started on ${p.id}`, target: p.id, detail: { ref: s.ref, url: s.url, considered }, created_at: now() } as any);
    return { provider: p.id, action: `started on ${p.id}`, considered };
  }
  await save(store, l);
  return { provider: null, action: 'no provider available', considered };
}

// ---- Adapters ----
type F = typeof fetch;

/** GitHub Actions (the private repo's own workflows). Its budget gate counts the minutes; the router only checks
 * that GitHub is starting jobs at all. */
export function githubProvider(o: { token?: string; repo: string; fetchFn: F; blocked: () => Promise<boolean> }): Provider {
  const h = { authorization: `Bearer ${o.token}`, accept: 'application/vnd.github+json', 'user-agent': 'invention-os-router', 'x-github-api-version': '2022-11-28' };
  return {
    id: 'github', privacy: ['private', 'public'], sandbox: true, free_minutes_month: 2000, configured: !!o.token, needs_ticket: false,
    async blocked() { return (await o.blocked()) ? 'not starting jobs (free Actions minutes used up)' : null; },
    async start(w) {
      const r = await o.fetchFn(`https://api.github.com/repos/${o.repo}/actions/workflows/compute-lab.yml/dispatches`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ ref: 'main', inputs: w.inputs }) });
      return r.status === 204 ? { ok: true, ref: `dispatch-${Date.now()}`, detail: 'dispatched' } : { ok: false, detail: `dispatch refused (${r.status})` };
    },
    async settle(r) {
      const x = await o.fetchFn(`https://api.github.com/repos/${o.repo}/actions/workflows/compute-lab.yml/runs?per_page=5&created=>=${r.at.slice(0, 19)}`, { headers: h });
      if (!x.ok) return null;
      const run = ((await x.json()) as any).workflow_runs?.at(-1);
      if (!run) return Date.now() - Date.parse(r.at) > 30 * 60_000 ? { done: true, ok: false, minutes: 0, detail: 'run never appeared' } : null;
      if (run.status !== 'completed') return { done: false, ok: false, minutes: 0 };
      return { done: true, ok: run.conclusion === 'success', minutes: (Date.parse(run.updated_at) - Date.parse(run.run_started_at ?? run.created_at)) / 60_000, detail: run.conclusion };
    },
  };
}

/** CircleCI Free: 30,000 credits a month, no card, jobs stop (never bill) when credits run out. The lab uses the
 * Linux VM "medium" class (10 credits a minute), so 3,000 minutes. The pipeline reads .circleci/config.yml from the
 * private repo; the project is private, so its logs and artifacts are visible only to the owner. */
export const CIRCLECI_CREDITS_PER_MIN = 10;
export function circleciProvider(o: { token?: string; project: string; fetchFn: F; branch?: string }): Provider {
  const h = { 'Circle-Token': o.token ?? '', 'content-type': 'application/json', accept: 'application/json' };
  const api = 'https://circleci.com/api/v2';
  return {
    id: 'circleci', privacy: ['private', 'public'], sandbox: true, free_minutes_month: 30000 / CIRCLECI_CREDITS_PER_MIN, configured: !!o.token, needs_ticket: true,
    async blocked() {
      const r = await o.fetchFn(`${api}/me`, { headers: h });
      return r.ok ? null : `token refused (${r.status})`;
    },
    async start(w, ticket) {
      const r = await o.fetchFn(`${api}/project/${o.project}/pipeline`, { method: 'POST', headers: h, body: JSON.stringify({ branch: o.branch ?? 'main', parameters: { run_lab: true, ticket: ticket ?? '', plan: w.inputs.plan ?? '1', benchmark: w.inputs.benchmark ?? '' } }) });
      const b = (await r.json().catch(() => ({}))) as any;
      if (!r.ok || !b.id) return { ok: false, detail: `pipeline refused (${r.status}: ${String(b.message ?? '').slice(0, 120)})` };
      return { ok: true, ref: b.id, url: `https://app.circleci.com/pipelines/${o.project.replace(/^gh\//, 'github/')}/${b.number}`, detail: 'pipeline created' };
    },
    async settle(r) {
      const x = await o.fetchFn(`${api}/pipeline/${r.ref}/workflow`, { headers: h });
      if (!x.ok) return null;
      const items = ((await x.json()) as any).items ?? [];
      if (!items.length) return Date.now() - Date.parse(r.at) > 30 * 60_000 ? { done: true, ok: false, minutes: 0, detail: 'no workflow ran' } : null;
      if (items.some((i: any) => ['running', 'on_hold', 'failing'].includes(i.status))) return { done: false, ok: false, minutes: 0 };
      const mins = items.reduce((s: number, i: any) => s + (i.stopped_at ? (Date.parse(i.stopped_at) - Date.parse(i.created_at)) / 60_000 : 0), 0);
      return { done: true, ok: items.every((i: any) => i.status === 'success'), minutes: mins, detail: items.map((i: any) => i.status).join(',') };
    },
  };
}
