// Cloudflare Worker: private dashboard + JSON API (fetch) and the scheduler (cron).
import { Engine } from '../engine/engine.js';
import { loadSeed, type MissionSeed } from '../engine/seed.js';
import { Supervisor } from '../engine/supervisor.js';
import { d1Adapter } from '../store/sql.js';
import { Store } from '../store/store.js';
import { webTools } from '../tools/research.js';
import { providersFromEnv, type Env } from './config.js';
import { DASHBOARD_HTML } from './dashboard.js';
import { silent, telegramOwner } from '../tools/notify.js';

function engineFor(env: Env, missionAllowlist: string[] = []) {
  const store = new Store(d1Adapter(env.DB));
  const sup = new Supervisor(store, providersFromEnv(env));
  const tools = webTools({ allowlist: missionAllowlist, githubToken: env.GITHUB_TOKEN });
  const notifier = env.OWNER_TELEGRAM_BOT_TOKEN && env.OWNER_CHAT_ID ? telegramOwner(env.OWNER_TELEGRAM_BOT_TOKEN, env.OWNER_CHAT_ID) : silent;
  return { store, engine: new Engine(store, sup, tools, { log: m => console.log(m), notifier }) };
}

async function allowlist(store: Store) {
  return [...new Set((await store.missions()).flatMap(m => m.policy.fetchAllowlist ?? []))];
}

function safeEq(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function authed(req: Request, env: Env) {
  const bearer = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
  const cookie = /(?:^|;\s*)ie_token=([^;]+)/.exec(req.headers.get('cookie') ?? '')?.[1] ?? '';
  return safeEq(bearer, env.ADMIN_TOKEN) || safeEq(decodeURIComponent(cookie), env.ADMIN_TOKEN);
}
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!env.ADMIN_TOKEN) return new Response('ADMIN_TOKEN secret is not set', { status: 500 });
    if (url.pathname === '/login' && req.method === 'POST') {
      const token = String((await req.formData()).get('token') ?? '');
      if (!safeEq(token, env.ADMIN_TOKEN)) return new Response('denied', { status: 403 });
      return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': `ie_token=${encodeURIComponent(token)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000` } });
    }
    if (!authed(req, env)) {
      if (url.pathname.startsWith('/api/')) return json({ error: 'unauthorised' }, 401);
      return new Response(`<!doctype html><meta name=viewport content="width=device-width"><title>Invention Engine</title><form method=post action=/login style="font:16px system-ui;margin:20vh auto;max-width:320px;padding:16px"><h1 style="font-size:20px">Invention Engine</h1><input name=token type=password placeholder="Admin token" style="width:100%;padding:10px;font-size:16px"><button style="margin-top:8px;padding:10px 16px;font-size:16px">Sign in</button></form>`, { headers: { 'content-type': 'text/html' } });
    }

    const { store, engine } = engineFor(env, await allowlist(new Store(d1Adapter(env.DB))));
    if (url.pathname === '/' ) return new Response(DASHBOARD_HTML, { headers: { 'content-type': 'text/html; charset=utf-8' } });

    if (url.pathname === '/api/state') {
      const missions = await store.missions();
      const id = url.searchParams.get('mission') ?? missions[0]?.id;
      if (!id) return json({ missions });
      const day = new Date(); day.setUTCHours(0, 0, 0, 0);
      return json({
        missions, mission: await store.mission(id),
        hypotheses: await store.hypotheses(id, '1=1', []),
        claims: await store.claims(id),
        sources: await store.list('sources', 'mission_id=?', [id]),
        gaps: await store.list('gaps', 'mission_id=?', [id], 'rowid DESC'),
        experiments: await store.experiments(id),
        approvals: await store.list('approvals', 'mission_id=?', [id], 'rowid DESC'),
        decisions: await store.list('decisions', 'mission_id=?', [id], 'rowid DESC LIMIT 80'),
        history: await store.list('history', 'mission_id=?', [id], 'cycle DESC'),
        artifacts: await store.list('artifacts', 'mission_id=?', [id], 'rowid DESC LIMIT 30'),
        metrics: await store.metrics(id),
        emergency_stop: await store.getSystem('emergency_stop'),
        method_changes: await store.methodChanges(id),
        costs: { today: await store.spent(day.toISOString(), id), total: await store.spent('1970-01-01', id) },
        events: await store.list('events', "mission_id=? AND status IN ('pending','deferred','failed')", [id], 'run_after LIMIT 20'),
      });
    }
    if (url.pathname === '/api/export') return new Response(JSON.stringify(await store.exportAll()), { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="invention-engine-export.json"' } });
    if (url.pathname === '/api/tree') return json(await store.inventionTree(url.searchParams.get('mission') ?? ''));
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      await store.setSystem('emergency_stop', b.on === false ? 'off' : 'on');
      return json({ emergency_stop: await store.getSystem('emergency_stop') });
    }
    if (url.pathname === '/api/experiments/ready') {
      // Approved prototype experiments with their code, for the sandbox runner.
      const ready = await store.list<any>('experiments', "status='ready' AND kind='prototype'");
      const out = [];
      for (const e of ready) {
        const art = (await store.list<any>('artifacts', "kind='prototype' AND name=?", [`${e.id}.txt`]))[0];
        if (art) { out.push({ id: e.id, code: art.content }); await store.update('experiments', e.id, { status: 'running' }); }
      }
      return json(out);
    }
    if (req.method !== 'POST') return json({ error: 'not found' }, 404);
    const body: any = await req.json().catch(() => ({}));
    let m: RegExpMatchArray | null;

    if (url.pathname === '/api/missions') {
      const mission = await loadSeed(store, body as MissionSeed);
      await engine.startCycle(mission.id);
      return json(mission, 201);
    }
    if ((m = url.pathname.match(/^\/api\/missions\/([\w-]+)\/(cycle|pause|resume)$/))) {
      if (m[2] === 'cycle') await engine.startCycle(m[1]);
      else await store.update('missions', m[1], { status: m[2] === 'pause' ? 'paused' : 'active' });
      return json({ ok: true });
    }
    if ((m = url.pathname.match(/^\/api\/approvals\/([\w-]+)$/))) {
      const ap = await store.get<any>('approvals', m[1]); if (!ap) return json({ error: 'no such approval' }, 404);
      await store.emit(ap.mission_id, 'approval.decided', { approval_id: ap.id, approved: !!body.approved, note: body.note ?? null });
      await engine.tick(5);
      return json({ ok: true });
    }
    if ((m = url.pathname.match(/^\/api\/experiments\/([\w-]+)\/result$/))) {
      const ex = await store.get<any>('experiments', m[1]); if (!ex) return json({ error: 'no such experiment' }, 404);
      await store.emit(ex.mission_id, 'experiment.result', { experiment_id: ex.id, passed: !!body.passed, metric_value: body.metric_value, result: String(body.result ?? ''), source_url: body.source_url });
      return json({ ok: true, processed: await engine.tick(1) });
    }
    if (url.pathname === '/api/tick') return json({ processed: await engine.tick(Number(body.limit) || 5) });
    return json({ error: 'not found' }, 404);
  },

  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext) {
    const store = new Store(d1Adapter(env.DB));
    const { engine } = engineFor(env, await allowlist(store));
    // Small batches keep each invocation inside free-plan CPU/subrequest limits.
    ctx.waitUntil(engine.tick(4));
  },
};
