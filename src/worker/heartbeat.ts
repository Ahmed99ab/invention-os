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

export async function heartbeat(store: Store, token: string | undefined, repo: string, fetchFn: typeof fetch = fetch) {
  if (!token) return { enabled: false };
  const h = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'invention-os-heartbeat', 'x-github-api-version': '2022-11-28' };
  const out: { workflow: string; last_run: string | null; action: string }[] = [];
  for (const [file, hours] of Object.entries(WATCHED)) {
    try {
      const r = await fetchFn(`https://api.github.com/repos/${repo}/actions/workflows/${file}/runs?per_page=1`, { headers: h });
      if (!r.ok) { out.push({ workflow: file, last_run: null, action: `could not read runs (${r.status})` }); continue; }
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
  return { enabled: true, workflows: out };
}
