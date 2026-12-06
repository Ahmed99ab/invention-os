// Cloudflare Worker: private dashboard + JSON API (fetch) and the scheduler (cron).
import { Engine } from '../engine/engine.js';
import { BudgetExceeded, globalBudget } from '../engine/supervisor.js';
import { evalComplete, evalPatch, evalProfile, recordEval, recordGate, recordVerification, verificationEvidence, verificationState } from '../verification/evidence.js';
import { loadSeed, type MissionSeed } from '../engine/seed.js';
import { Supervisor } from '../engine/supervisor.js';
import { d1Adapter } from '../store/sql.js';
import { Store } from '../store/store.js';
import { cachedTools, htmlToText, webTools } from '../tools/research.js';
import { poolFromEnv, type Env } from './config.js';
import { DASHBOARD_HTML } from './dashboard.js';
import { pwaAsset } from './pwa.js';
import { silent, telegramOwner } from '../tools/notify.js';
import { Evolution } from '../evolution/evolution.js';
import { PROTECTED, AUTONOMOUS_SURFACES } from '../evolution/policy.js';
import { Security, machineAllowed, verifyAccess } from '../security/auth.js';
import { LOGIN_PAGE } from '../security/login-page.js';
import { claimLab, enqueueLab, finishLab, labCatalogue, type LabRun } from '../lab/queue.js';
import { comparePredictions, type Observation } from '../lab/experiment.js';
import { PLATFORMS } from '../lab/platforms.js';
import { computeFinal, computeIteration, computeQueue, planCompute } from '../compute/compute.js';
import { outputs } from '../compute/outputs.js';
import { benchmarks, registerBenchmarks } from '../compute/benchmarks.js';
import { registerTools, tools } from '../compute/tools.js';
import { ledger, studyPrepared, type GeoFetch } from '../compute/studies.js';
import { acquisitions, installPlan, reportTrial, vetRequests, type HttpJson } from '../compute/acquire.js';
import { catalog, discoverModels, benchmarkOne } from '../kernel/models.js';
import { mayReceive } from '../security/ai-policy.js';
import { heartbeat, autonomyWindow, scheduleAutonomy, closeAutonomy, alarmMinutes, recordAutonomyResults, recordAutonomyNotice, researchDue } from './heartbeat.js';
import { chat, drill, findWeaknesses, kernelContext, reportIncident, requeueEvents, writePatch } from '../kernel/kernel.js';
import { LIMITS, NEVER } from '../kernel/constitution.js';

const notifierFor = (env: Env) => env.OWNER_TELEGRAM_BOT_TOKEN && env.OWNER_CHAT_ID ? telegramOwner(env.OWNER_TELEGRAM_BOT_TOKEN, env.OWNER_CHAT_ID) : silent;

async function engineFor(env: Env, missionAllowlist: string[] = []) {
  const store = new Store(d1Adapter(env.DB));
  const adopted = JSON.parse((await store.getSystem('evolution:models').catch(() => null)) ?? '[]');
  const catalog = JSON.parse((await store.getSystem('models:catalog').catch(() => null)) ?? '[]');
  const sup = new Supervisor(store, poolFromEnv(env, store, adopted, catalog));
  sup.shortWaitMs = 65_000;   // wait out a per-minute free-tier limit rather than park a stage
  const tools = cachedTools(webTools({ allowlist: missionAllowlist, githubToken: env.GITHUB_TOKEN, patentsViewKey: env.PATENTSVIEW_API_KEY }), store);
  const notifier = notifierFor(env);
  return { store, engine: new Engine(store, sup, tools, { log: m => console.log(m), notifier, rollCycleOnCap: true }), evolution: new Evolution(store, async msg => { await notifier.notify(msg); }) };
}

async function routes(env: Env, store: Store) {
  const pool = poolFromEnv(env, store, JSON.parse((await store.getSystem('evolution:models')) ?? '[]'), JSON.parse((await store.getSystem('models:catalog')) ?? '[]'));
  const roles = ['chief_scientist', 'explorer', 'protocol_researcher', 'inventor', 'cross_domain', 'engineer', 'experimenter', 'devils_advocate', 'economist', 'memory', 'evolution', 'supervisor'] as const;
  const out: Record<string, string[]> = {};
  for (const r of roles) out[r] = (await pool.candidates(r)).slice(0, 3).map(m => m.id);
  const cooling: Record<string, string> = {};
  for (const m of pool.models) { const u = await pool.coolingUntil(m); if (u) cooling[m.id] = u; }
  return { models: pool.models.map(m => ({ id: m.id, tier: m.tier, family: m.family, model: m.provider.model, free: m.provider.price[0] === 0 && m.provider.price[1] === 0 })), by_role: out, cooling };
}

/** NCBI E-utilities (public, read-only, free; at most 3 requests a second without a key): GEO dataset discovery for
 *  the biology lab. Only this fixed host is reachable through it, and only GET. */
const geoFetch: GeoFetch = async (path) => {
  if (!/^(esearch|esummary)\.fcgi\?/.test(path)) throw new Error('only GEO search and summary are allowed');
  await new Promise(r => setTimeout(r, 400));
  const r = await fetch(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/${path}`, { headers: { 'user-agent': 'invention-os-biolab/1.0' } });
  if (!r.ok) throw new Error(`GEO ${r.status}`);
  return r.json();
};

/** Capability gateway sources (public, read-only JSON APIs): PyPI, Hugging Face Hub, GitHub search. Only these hosts,
 *  only GET, no credentials sent to any of them. */
const GATEWAY_HOSTS = new Set(['pypi.org', 'huggingface.co', 'api.github.com']);
const gatewayJson: HttpJson = async (url) => {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !GATEWAY_HOSTS.has(u.hostname)) throw new Error(`host not allowed: ${u.hostname}`);
  const r = await fetch(u.toString(), { headers: { 'user-agent': 'invention-os-lab/1.0', accept: 'application/json' } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${u.hostname} ${r.status}`);
  return r.json();
};

async function allowlist(store: Store) {
  return [...new Set((await store.missions()).flatMap(m => m.policy.fetchAllowlist ?? []))];
}

const SEC_HEADERS = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer', 'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const HTML = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...SEC_HEADERS };
const json = (v: unknown, status = 200, extra: Record<string, string> = {}) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...SEC_HEADERS, ...extra } });
const withCookie = (r: { status: number; cookie?: string; error?: string; [k: string]: unknown }) => {
  const { cookie, status, ...rest } = r;
  return json(rest.error ? { error: rest.error } : (rest.options ?? rest), status, cookie ? { "set-cookie": cookie } : {});
};

const cleanBudget = (b: any) => {
  const out: Record<string, number> = {};
  for (const k of ['usdPerDay', 'maxModelCallsPerDay']) if (b?.[k] !== undefined) { const v = Number(b[k]); if (Number.isFinite(v) && v >= 0 && v <= 100000) out[k] = v; }
  return out;
};
const cleanRepos = (r: any) => (Array.isArray(r) ? r : []).filter(x => x?.repo && /^[\w.-]+\/[\w.-]+$/.test(x.repo)).slice(0, 20).map(x => ({ name: String(x.name ?? x.repo).slice(0, 80), repo: x.repo, notes: x.notes ? String(x.notes).slice(0, 500) : undefined }));

async function projectsOverview(store: Store) {
  const day = new Date(); day.setUTCHours(0, 0, 0, 0);
  const out = [];
  for (const p of await store.projects()) {
    const missions = await store.missionsOf(p.id);
    const docs = (await store.db.all<{ n: number }>('SELECT COUNT(*) n FROM documents WHERE project_id=?', [p.id]))[0]?.n ?? 0;
    out.push({ ...p, missions: missions.map(mi => ({ id: mi.id, title: mi.title, status: mi.status, cycle: mi.cycle })), documents: docs, spent_today: await store.spentProject(p.id, day.toISOString()) });
  }
  return out;
}

/** Import into a project: pasted text or a file's text, a GitHub repository, or any https page or paper. Read-only. */
async function importDocument(store: Store, projectId: string, b: any, env: Env) {
  const kind = ['repo', 'doc', 'paper', 'file', 'note'].includes(b.kind) ? b.kind : 'doc';
  const title = String(b.title ?? b.url ?? 'document').slice(0, 300);
  if (typeof b.content === 'string' && b.content.trim()) return store.addDocument({ project_id: projectId, kind, title, url: b.url ?? null, content: b.content });
  const u = String(b.url ?? '').trim();
  const gh = /^(?:https:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u);
  if (kind === 'repo' && gh) {
    const doc = await webTools({ allowlist: [], githubToken: env.GITHUB_TOKEN }).inspectRepo(gh[1]);
    const p = await store.project(projectId);
    if (p && !p.repos.some(r => r.repo === gh[1])) await store.update('projects', projectId, { repos: [...p.repos, { name: gh[1].split('/')[1], repo: gh[1] }] });
    return store.addDocument({ project_id: projectId, kind: 'repo', title: gh[1], url: doc.url, content: doc.text });
  }
  if (!/^https:\/\//.test(u)) throw new Error('give text content, a GitHub repository (owner/name), or an https URL');
  const r = await fetch(u, { headers: { 'user-agent': 'InventionOS/1.0 (owner import)' }, redirect: 'follow' });
  if (!r.ok) throw new Error(`fetch failed: ${r.status}`);
  const type = r.headers.get('content-type') ?? '';
  if (/pdf/.test(type)) throw new Error('PDF text extraction is not built yet: paste the text, or link the HTML/abstract page');
  const raw = (await r.text()).slice(0, 2_000_000);
  const t = /html/.test(type) ? htmlToText(raw) : { title, text: raw };
  return store.addDocument({ project_id: projectId, kind, title: b.title ? title : (t.title || title), url: u, content: t.text });
}

export default {
  // An uncaught exception shows Cloudflare's bare "Error 1101" page with nothing to go on (2026-12-06). Every request
  // is now answered: the error is logged (Workers Logs) and the owner sees which route failed and why.
  async fetch(req: Request, env: Env): Promise<Response> {
    // Owner pause (2026-12-06): PAUSED=1 in wrangler.toml stops all work; nothing reads or writes the database.
    if (env.PAUSED === '1') return new Response('<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><body style="font:16px system-ui;padding:24px" dir=rtl><h1>Invention OS</h1><p>متوقف مؤقتاً بطلب المالك · Paused by the owner</p>', { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
    try { return await worker.fetch(req, env); }
    catch (e) {
      const path = new URL(req.url).pathname, msg = (e as Error)?.message ?? String(e);
      console.error(JSON.stringify({ at: new Date().toISOString(), path, method: req.method, error: msg, stack: (e as Error)?.stack?.slice(0, 1500) }));
      const busy = /D1_|database|overloaded|rows read|limit/i.test(msg);
      const text = busy ? 'The database is busy or over its free daily limit; please try again in a minute.' : 'Something failed while answering this request.';
      return path.startsWith('/api/') ? json({ error: text, detail: msg.slice(0, 300) }, 503)
        : new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><body style="font:16px system-ui;padding:24px"><h1>Invention OS</h1><p>${text}</p><pre style="white-space:pre-wrap;color:#666">${msg.slice(0, 300).replace(/[<&]/g, c => c === '<' ? '&lt;' : '&amp;')}</pre><p><a href="/">Reload</a></p>`, { status: 503, headers: HTML });
    }
  },
  async scheduled(c: ScheduledController, env: Env, ctx: ExecutionContext) { if (env.PAUSED === '1') return; return worker.scheduled(c, env, ctx); },
};
const worker = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (!env.ADMIN_TOKEN) return new Response('ADMIN_TOKEN secret is not set', { status: 500 });
    const store0 = new Store(d1Adapter(env.DB));
    const notify0 = notifierFor(env);
    const sec = new Security(store0, env, async m => { await notify0.notify(m); });

    // Layer 1: when Cloudflare Access is configured, every request must carry a valid Access token for the owner
    // (or a service token for the runners). This also stops anyone reaching the Worker around Access.
    const access = await verifyAccess(req, env);
    if (access.configured && !access.ok) {
      await sec.event(req, 'access_denied', 'cloudflare-access', access.reason ?? '');
      return url.pathname.startsWith('/api/') ? json({ error: 'unauthorised' }, 401) : new Response('Unauthorised', { status: 401, headers: HTML });
    }
    const asset = pwaAsset(url.pathname); if (asset) return asset;

    // Layer 2: passkey sign-in and server-side sessions.
    if (url.pathname === '/login' && req.method === 'GET') return new Response(LOGIN_PAGE({ hasPasskey: (await sec.passkeys()).length > 0, hasPassword: await sec.hasPassword() }), { headers: HTML });
    const who = await sec.identify(req);
    if (req.method === 'POST') {
      // Cross-site requests are refused even with a valid session (the session cookie is SameSite=Strict as well).
      const origin = req.headers.get('origin');
      if (origin && origin !== url.origin) return json({ error: 'cross-site request refused' }, 403);
    }
    if (url.pathname.startsWith('/auth/') && req.method === 'POST') {
      const body: any = await req.json().catch(() => ({}));
      if (url.pathname === '/auth/register/options') return withCookie(await sec.registrationOptions(req, who, body));
      if (url.pathname === '/auth/register/verify') return withCookie(await sec.registrationVerify(req, body));
      if (url.pathname === '/auth/login/options') return withCookie(await sec.authenticationOptions(req));
      if (url.pathname === '/auth/login/verify') return withCookie(await sec.authenticationVerify(req, body));
      if (url.pathname === '/auth/password/login') return withCookie(await sec.passwordLogin(req, body));
      if (url.pathname === '/auth/password/set') return withCookie(await sec.setPassword(req, who, body));
      return json({ error: 'not found' }, 404);
    }
    if (url.pathname === '/logout') return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': await sec.logout(req) } });
    if (!who) {
      if (url.pathname.startsWith('/api/')) { if (req.headers.get('authorization')) await sec.fail(req, 'bearer', url.pathname); return json({ error: 'unauthorised' }, 401); }
      return new Response(null, { status: 303, headers: { location: '/login' } });
    }
    if (who.kind === 'machine' && (!machineAllowed(who.scope, req.method, url.pathname) || (access.configured && !access.service))) return json({ error: `forbidden for the ${who.scope} token` }, 403);
    const actor = who.kind === 'owner' ? 'owner' : who.scope;
    let m: RegExpMatchArray | null;

    const { store, engine, evolution } = await engineFor(env, await allowlist(new Store(d1Adapter(env.DB))));
    if (url.pathname === '/') return new Response(DASHBOARD_HTML, { headers: HTML });

    if (url.pathname === '/api/projects' && req.method === 'GET') return json(await projectsOverview(store));
    if ((m = url.pathname.match(/^\/api\/projects\/([\w-]+)$/)) && req.method === 'GET') {
      const p = await store.project(m[1]); if (!p) return json({ error: 'no such project' }, 404);
      const docs = (await store.documents(p.id)).map(d => ({ id: d.id, kind: d.kind, title: d.title, url: d.url, size: d.content.length, created_at: d.created_at }));
      return json({ project: p, missions: await store.missionsOf(p.id), documents: docs,
        connections: await store.list<any>('connections', 'to_project=? OR from_project=?', [p.id, p.id], 'created_at DESC LIMIT 100') });
    }
    if (url.pathname === '/api/state') {
      const projectFilter = url.searchParams.get('project');
      const missions = projectFilter ? await store.missionsOf(projectFilter) : await store.missions();
      const id = url.searchParams.get('mission') ?? missions[0]?.id;
      const settings = { ui_lang: (await store.getSystem('ui_lang')) ?? 'ar', global_budget: await globalBudget(store) };
      const projects = await projectsOverview(store);
      if (!id) return json({ missions, settings, projects });
      const day = new Date(); day.setUTCHours(0, 0, 0, 0);
      return json({
        settings, projects, missions, mission: await store.mission(id),
        hypotheses: await store.hypotheses(id, '1=1', []),
        claims: await store.claims(id),
        sources: await store.list('sources', 'mission_id=?', [id]),
        gaps: await store.list('gaps', 'mission_id=?', [id], 'rowid DESC'),
        experiments: await store.experiments(id),
        approvals: await store.list('approvals', 'mission_id=?', [id], 'rowid DESC'),
        decisions: await store.list('decisions', 'mission_id=?', [id], 'created_at DESC, rowid DESC LIMIT 80'),
        history: await store.list('history', 'mission_id=?', [id], 'cycle DESC'),
        artifacts: await store.list('artifacts', 'mission_id=?', [id], 'rowid DESC LIMIT 30'),
        metrics: await store.metrics(id),
        emergency_stop: await store.getSystem('emergency_stop'),
        costs_by_model: await store.db.all(`SELECT provider, model, role, COUNT(*) calls, SUM(tokens_in + tokens_out) tokens, SUM(usd) usd FROM costs WHERE mission_id=? GROUP BY provider, model, role ORDER BY calls DESC`, [id]),
        routes: await routes(env, store),
        strategy: await store.activeStrategy(),
        strategies: await store.strategies(),
        bookmarks: await store.list('bookmarks', 'mission_id=?', [id], 'rowid DESC'),
        method_changes: await store.methodChanges(id),
        costs: { today: await store.spent(day.toISOString(), id), total: await store.spent('1970-01-01', id) },
        events: await store.list('events', "mission_id=? AND status IN ('pending','deferred','failed')", [id], 'run_after LIMIT 20'),
        outputs: await outputs(store, id),
        compute_runs: await store.list('compute_runs', 'mission_id=?', [id], 'created_at DESC LIMIT 60'),
      });
    }
    if (url.pathname === '/api/export') return new Response(JSON.stringify(await store.exportAll()), { headers: { 'content-type': 'application/json', 'content-disposition': 'attachment; filename="invention-engine-export.json"' } });
    if (url.pathname === '/api/security' && req.method === 'GET') return json(await sec.overview(who.kind === 'owner' ? who.sessionId : null, access));
    if (url.pathname === '/api/evolution' && req.method === 'GET') return json({ ...(await evolution.overview()), protected: PROTECTED, autonomous_surfaces: AUTONOMOUS_SURFACES, emergency_stop: await store.getSystem('emergency_stop') });
    if (url.pathname === '/api/strategies' && req.method === 'GET') return json({ active: await store.activeStrategy(), all: await store.strategies() });
    if (url.pathname === '/api/search') {
      // Scope: one mission (default), one project (all its missions), or global (projects that allow sharing, plus
      // the given project). Isolated projects are never searched from outside.
      const q = url.searchParams.get('q') ?? '', scope = url.searchParams.get('scope') ?? 'mission', pid = url.searchParams.get('project');
      if (scope === 'mission') return json(await store.searchMemory(url.searchParams.get('mission') ?? '', q));
      const projects = scope === 'project' ? (pid ? [pid] : []) : (await store.projects()).filter(p => p.id === pid || ['share', 'both'].includes(p.sharing)).map(p => p.id);
      const out: any = { claims: [], hypotheses: [], history: [], documents: [] };
      for (const projectId of projects) {
        for (const mi of await store.missionsOf(projectId)) {
          const r = await store.searchMemory(mi.id, q, 10);
          for (const k of ['claims', 'hypotheses', 'history'] as const) out[k].push(...r[k].map((x: any) => ({ ...x, project_id: projectId })));
        }
        out.documents.push(...(await store.searchDocuments(projectId, q)));
      }
      return json(out);
    }
    if (url.pathname === '/api/tree') return json(await store.inventionTree(url.searchParams.get('mission') ?? ''));
    if (url.pathname === '/api/stop' && req.method === 'POST') {
      const b: any = await req.json().catch(() => ({}));
      await store.setSystem('emergency_stop', b.on === false ? 'off' : 'on');
      return json({ emergency_stop: await store.getSystem('emergency_stop') });
    }
    // ---------------- hypothesis and simulation lab (virtual experiments; never real-world evidence)
    if (url.pathname === '/api/lab') {
      const pf = url.searchParams.get('project');
      const runs = await store.list<LabRun>('lab_runs', pf ? 'project_id=?' : '1=1', pf ? [pf] : [], 'created_at DESC LIMIT 50');
      return json({
        simulated: true,
        runs: runs.map(r => ({ id: r.id, title: r.title, status: r.status, verdict: r.verdict, model: r.spec.model, platform: r.spec.platform ?? null, project_id: r.project_id, mission_id: r.mission_id, experiment_id: r.experiment_id, hypothesis: r.spec.hypothesis.text, cost: r.report?.cost ?? null, error: r.error, created_at: r.created_at, updated_at: r.updated_at })),
        queued: runs.filter(r => r.status === 'queued' || r.status === 'running').length,
        observations: (await store.list<any>('lab_observations', '1=1', [], 'created_at DESC LIMIT 100')).length,
        catalogue: labCatalogue(),
      });
    }
    if (url.pathname === '/api/ticker') {
      if (!env.TICKER) return json({ scheduler: 'cron' });
      const r = await env.TICKER.get(env.TICKER.idFromName('main')).fetch('https://ticker/arm');
      return json({ scheduler: 'durable-object-alarm', ...(await r.json() as object) });
    }
    if (url.pathname === '/api/lab/platforms') return json(Object.values(PLATFORMS).map(p => ({ id: p.id, name: p.name, docs: p.docs, rate_limits: p.rateLimits, rules: p.rules, params: p.params, cost_per_request_usd: p.costPerRequestUsd })));
    if (url.pathname === '/api/lab/queue') return json(await claimLab(store, Number(url.searchParams.get('limit')) || 5));
    if ((m = url.pathname.match(/^\/api\/lab\/runs\/([\w-]+)$/))) {
      const r = await store.get<LabRun>('lab_runs', m[1]); if (!r) return json({ error: 'no such lab run' }, 404);
      const obs = await store.list<any>('lab_observations', 'run_id=?', [r.id], 'created_at');
      const comparisons = r.report ? [...new Set(obs.map(o => o.arm))].flatMap(arm => comparePredictions(r.report!, obs.filter(o => o.arm === arm).map(o => ({ ...o, consented: !!o.consented })) as Observation[], arm).map(c => ({ arm, ...c }))) : [];
      return json({ ...r, observations: obs, comparisons });
    }
    if (url.pathname === '/api/outputs') {
      const id = url.searchParams.get('mission') ?? (await store.missions())[0]?.id;
      return id ? json(await outputs(store, id)) : json({ error: 'no mission' }, 404);
    }
    if (req.method === 'GET' && url.pathname === '/api/kernel/missions') {
      // Light read for the kernel and the test harness: per mission, hypothesis states and the latest decisions.
      const out = [];
      for (const mi of await store.missions()) out.push({
        id: mi.id, title: mi.title, status: mi.status, cycle: mi.cycle,
        hypotheses: await store.db.all('SELECT status, COUNT(*) n FROM hypotheses WHERE mission_id=? GROUP BY status', [mi.id]),
        experiments: await store.db.all('SELECT kind, status, COUNT(*) n FROM experiments WHERE mission_id=? GROUP BY kind, status', [mi.id]),
        decisions: (await store.db.all<any>('SELECT agent, action, rationale, created_at FROM decisions WHERE mission_id=? ORDER BY rowid DESC LIMIT 25', [mi.id])).map(d => ({ ...d, rationale: String(d.rationale ?? '').slice(0, 240) })),
        pending_events: await store.db.all('SELECT type, status, COUNT(*) n FROM events WHERE mission_id=? AND status != \'done\' GROUP BY type, status', [mi.id]),
      });
      return json(out);
    }
    if (req.method === 'GET' && url.pathname === '/api/kernel/models') return json({ catalog: await catalog(store), routes: await routes(env, store) });
    if (req.method === 'GET' && url.pathname === '/api/kernel/autonomy-test') return json({ window: await autonomyWindow(store), results: JSON.parse((await store.getSystem('autonomy:results')) ?? '{}'), selection: JSON.parse((await store.getSystem('autonomy:selection')) ?? 'null'), certified: JSON.parse((await store.getSystem('autonomy:certified')) ?? 'null'), heartbeat: JSON.parse((await store.getSystem('heartbeat:last')) ?? 'null'), last_refusal: JSON.parse((await store.getSystem('heartbeat:last_refusal')) ?? 'null'), audit: await store.list('audit', "action LIKE '%autonomy test%' OR action LIKE 'missed scheduled%'", [], 'created_at DESC LIMIT 50') });
    if (req.method === 'GET' && url.pathname === '/api/kernel/incidents') return json(await store.list('kernel_incidents', '1=1', [], 'last_seen DESC LIMIT 100'));
    if (req.method === 'GET' && url.pathname === '/api/kernel/budget') return json({ limits: LIMITS, never: NEVER, measured: JSON.parse((await store.getSystem('kernel:budget')) ?? 'null') });
    if (req.method === 'GET' && url.pathname === '/api/kernel/context') return json(await kernelContext(engine));
    if (req.method === 'GET' && url.pathname === '/api/kernel/eval-profile') return json(await evalProfile(store));
    if (req.method === 'GET' && url.pathname === '/api/verification/evidence') return json(await verificationEvidence(store));
    if (req.method === 'GET' && url.pathname === '/api/verification') return json({ ...(await verificationState(store)), eval: JSON.parse((await store.getSystem('eval:history')) ?? '[]'), gate: JSON.parse((await store.getSystem('gate:history')) ?? '[]') });
    if (req.method === 'GET' && url.pathname === '/api/compute/benchmarks') return json(Object.values(await benchmarks(store)));
    if (req.method === 'GET' && url.pathname === '/api/compute/tools') return json(await tools(store));
    if (req.method === 'GET' && url.pathname === '/api/compute/acquisitions') return json(await acquisitions(engine));
    if (url.pathname === '/api/compute/queue') return json(await computeQueue(engine));
    if (req.method === 'GET' && (m = url.pathname.match(/^\/api\/biolab\/([\w-]+)$/))) return json(await ledger(engine, m[1]));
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
    if (url.pathname === '/api/verification') return json(await recordVerification(store, body));
    if (url.pathname === '/api/eval/patch') return json(await evalPatch(engine, body));
    if (url.pathname === '/api/eval/complete') return json(await evalComplete(engine, body));
    if (url.pathname === '/api/eval/results') return json(await recordEval(store, body));
    if (url.pathname === '/api/eval/gate') return json(await recordGate(store, body));

    // ---------------- lab writes
    if (url.pathname === '/api/lab/runs') {
      try { const q = await enqueueLab(store, body.spec ?? body, { project_id: body.project_id ?? null }); return json({ ok: true, id: q.run.id, reused: q.reused, status: q.run.status }); }
      catch (e) { return json({ error: (e as Error).message }, 400); }
    }
    if ((m = url.pathname.match(/^\/api\/lab\/runs\/([\w-]+)\/report$/))) {
      let r: LabRun | null;
      try { r = await finishLab(store, m[1], body); } catch (e) { return json({ error: (e as Error).message }, 400); }
      if (!r) return json({ error: 'no such lab run' }, 404);
      if (r.experiment_id && r.mission_id && r.report) {
        await store.emit(r.mission_id, 'experiment.result', { experiment_id: r.experiment_id, passed: r.report.verdict === 'supported', metric_value: r.report.comparison.diff, result: `${r.report.verdict}: ${r.report.verdict_reason}`, source_url: `lab:${r.id}`, simulated: true });
        await engine.tick(1);
      }
      return json({ ok: true, status: r.status, verdict: r.verdict });
    }
    if (url.pathname === '/api/lab/observations') {
      // Real observations, for comparing predictions and calibrating. Only consented, owner-supplied data.
      if (body.consented !== true) return json({ error: 'only observations from consented participants or the owner\'s own accounts are accepted (consented: true)' }, 400);
      const value = Number(body.value); if (!Number.isFinite(value) || !body.metric || !body.source) return json({ error: 'metric, value and source are required' }, 400);
      const run = body.run_id ? await store.get<LabRun>('lab_runs', String(body.run_id)) : null;
      if (body.run_id && !run) return json({ error: 'no such lab run' }, 404);
      const id = `obs_${crypto.randomUUID().slice(0, 12)}`;
      await store.insert('lab_observations', { id, project_id: run?.project_id ?? body.project_id ?? null, run_id: run?.id ?? null, arm: body.arm ?? null, metric: String(body.metric), value, n: body.n ?? null, source: String(body.source).slice(0, 500), consented: 1, note: body.note ? String(body.note).slice(0, 1000) : null, observed_at: body.observed_at ?? null, created_at: new Date().toISOString() });
      return json({ ok: true, id });
    }
    // ---------------- projects (workspaces)
    if (url.pathname === '/api/projects') {
      const name = String(body.name ?? '').trim();
      if (!name) return json({ error: 'name is required' }, 400);
      if (body.sharing && !['isolated', 'share', 'receive', 'both'].includes(body.sharing)) return json({ error: 'invalid sharing' }, 400);
      const p = await store.createProject({ name, description: body.description, objectives: Array.isArray(body.objectives) ? body.objectives : [], budget: cleanBudget(body.budget), sharing: body.sharing, repos: cleanRepos(body.repos) });
      await store.insert('audit', { id: `aud_${crypto.randomUUID()}`, actor, action: 'project created', target: p.id, detail: { name }, created_at: new Date().toISOString() });
      return json(p, 201);
    }
    if ((m = url.pathname.match(/^\/api\/projects\/([\w-]+)$/))) {
      const p = await store.project(m[1]); if (!p) return json({ error: 'no such project' }, 404);
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (body.name) patch.name = String(body.name).slice(0, 120);
      if (body.description !== undefined) patch.description = String(body.description).slice(0, 4000);
      if (Array.isArray(body.objectives)) patch.objectives = body.objectives.slice(0, 20).map(String);
      if (body.budget) patch.budget = cleanBudget(body.budget);
      if (body.sharing) { if (!['isolated', 'share', 'receive', 'both'].includes(body.sharing)) return json({ error: 'invalid sharing' }, 400); patch.sharing = body.sharing; }
      if (body.repos) patch.repos = cleanRepos(body.repos);
      await store.update('projects', p.id, patch);
      return json(await store.project(p.id));
    }
    if ((m = url.pathname.match(/^\/api\/projects\/([\w-]+)\/(archive|resume)$/))) {
      const p = await store.project(m[1]); if (!p) return json({ error: 'no such project' }, 404);
      const archive = m[2] === 'archive';
      await store.update('projects', p.id, { status: archive ? 'archived' : 'active', updated_at: new Date().toISOString() });
      for (const mi of await store.missionsOf(p.id)) {
        if (archive && mi.status === 'active') { await store.update('missions', mi.id, { status: 'paused' }); await store.decide(mi.id, null, 'human', 'project archived', p.name); }
        if (!archive && mi.status === 'paused') { await store.update('missions', mi.id, { status: 'active' }); await store.decide(mi.id, null, 'human', 'project resumed', p.name); await engine.startCycle(mi.id); }
      }
      return json({ ok: true });
    }
    if ((m = url.pathname.match(/^\/api\/projects\/([\w-]+)\/documents$/))) {
      const p = await store.project(m[1]); if (!p) return json({ error: 'no such project' }, 404);
      try { return json(await importDocument(store, p.id, body, env), 201); } catch (e) { return json({ error: (e as Error).message }, 400); }
    }
    if ((m = url.pathname.match(/^\/api\/projects\/([\w-]+)\/documents\/([\w-]+)\/delete$/))) {
      await store.db.run('DELETE FROM documents WHERE id=? AND project_id=?', [m[2], m[1]]);
      return json({ ok: true });
    }
    if (url.pathname === '/api/budget') {
      // Owner-only global limits across all projects. Paid models stay off while usdPerDay is 0.
      const cur = await globalBudget(store);
      const n = (v: unknown, max: number) => { const x = Number(v); if (!Number.isFinite(x) || x < 0 || x > max) throw new Error(`invalid value ${v}`); return x; };
      try {
        if (body.usdPerDay !== undefined) cur.usdPerDay = n(body.usdPerDay, 1000);
        if (body.maxModelCallsPerDay !== undefined) cur.maxModelCallsPerDay = Math.round(n(body.maxModelCallsPerDay, 100000));
      } catch (e) { return json({ error: (e as Error).message }, 400); }
      await store.setSystem('global_budget', JSON.stringify(cur));
      await store.insert('audit', { id: `aud_${crypto.randomUUID()}`, actor, action: 'global budget changed', target: null, detail: cur, created_at: new Date().toISOString() });
      return json(cur);
    }
    if (url.pathname === '/api/missions') {
      const seedIn = body as MissionSeed;
      // Every mission belongs to a project. Without one, it goes into the owner's general project.
      let projectId = (body as any).project_id ?? seedIn?.mission?.project_id ?? null;
      if (projectId && !(await store.project(projectId))) return json({ error: 'no such project' }, 400);
      if (!projectId) projectId = ((await store.projects()).find(p => p.name === 'عام · General') ?? await store.createProject({ name: 'عام · General', description: 'Missions not filed under a specific project.' })).id;
      if (seedIn?.mission) seedIn.mission.project_id = projectId;
      if (seedIn?.mission?.policy && !seedIn.mission.policy.language) seedIn.mission.policy.language = ((await store.getSystem('ui_lang')) ?? 'ar') as 'ar' | 'en';
      const mission = await loadSeed(store, seedIn);
      await engine.startCycle(mission.id);
      return json(mission, 201);
    }
    if ((m = url.pathname.match(/^\/api\/missions\/([\w-]+)\/(cycle|pause|resume|stop)$/))) {
      if (m[2] === 'cycle') await engine.startCycle(m[1]);
      else if (m[2] === 'stop') {
        // Stop ends the mission's work: queued events are cancelled. Resume starts it again from its saved state.
        await store.update('missions', m[1], { status: 'stopped' });
        await store.db.run(`UPDATE events SET status='done', error='mission stopped' WHERE mission_id=? AND status IN ('pending','deferred')`, [m[1]]);
      } else await store.update('missions', m[1], { status: m[2] === 'pause' ? 'paused' : 'active' });
      await store.decide(m[1], null, 'human', m[2], `mission ${m[2]}`);
      return json({ ok: true });
    }
    if ((m = url.pathname.match(/^\/api\/missions\/([\w-]+)\/policy$/))) {
      // Owner-editable limits: spending caps, model-call cap and output language. Everything else in the policy
      // (forbidden and paid capabilities, gating) changes only by editing the mission definition.
      const mission = await store.mission(m[1]);
      if (!mission) return json({ error: 'no such mission' }, 404);
      const b = body as any, policy = { ...mission.policy, budget: { ...mission.policy.budget } };
      const num = (v: unknown, max: number) => { const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > max) throw new Error(`invalid value ${v}`); return n; };
      try {
        if (b.budget?.usdPerDay !== undefined) policy.budget.usdPerDay = num(b.budget.usdPerDay, 1000);
        if (b.budget?.usdPerCycle !== undefined) policy.budget.usdPerCycle = num(b.budget.usdPerCycle, 1000);
        if (b.budget?.maxModelCallsPerCycle !== undefined) policy.budget.maxModelCallsPerCycle = Math.round(num(b.budget.maxModelCallsPerCycle, 500));
        if (b.language !== undefined) { if (!['ar', 'en'].includes(b.language)) throw new Error('language must be ar or en'); policy.language = b.language; }
      } catch (e) { return json({ error: (e as Error).message }, 400); }
      await store.update('missions', m[1], { policy, updated_at: new Date().toISOString() });
      await store.decide(m[1], null, 'human', 'policy changed', JSON.stringify({ budget: policy.budget, language: policy.language ?? 'ar' }));
      return json({ ok: true, policy });
    }
    if ((m = url.pathname.match(/^\/api\/missions\/([\w-]+)\/projects$/))) {
      const mis = await store.mission(m[1]); if (!mis) return json({ error: 'no such mission' }, 404);
      if (!body.name || !/^[\w.-]+\/[\w.-]+$/.test(String(body.repo ?? ''))) return json({ error: 'name and repo (owner/name) are required' }, 400);
      const projects = [...(mis.projects ?? []).filter(p => p.repo !== body.repo), { name: String(body.name), repo: String(body.repo), notes: body.notes ? String(body.notes) : undefined }];
      await store.update('missions', mis.id, { projects });
      await store.decide(mis.id, mis.cycle, 'human', 'connected project', `${body.name} (${body.repo}), read-only`);
      return json({ ok: true, projects });
    }
    if (url.pathname === '/api/bookmarks') {
      const row = { id: `bmk_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, mission_id: String(body.mission_id), target_type: String(body.target_type), target_id: String(body.target_id), note: body.note ? String(body.note) : null, created_at: new Date().toISOString() };
      await store.insert('bookmarks', row);
      return json(row, 201);
    }
    if ((m = url.pathname.match(/^\/api\/bookmarks\/([\w-]+)\/delete$/))) { await store.db.run('DELETE FROM bookmarks WHERE id=?', [m[1]]); return json({ ok: true }); }
    if (url.pathname === '/api/strategies') {
      const active = await store.activeStrategy();
      const s = await store.addStrategy({ name: String(body.name ?? 'candidate'), params: { ...active.params, ...(body.params ?? {}) }, status: 'candidate', parent_id: active.id, rationale: body.rationale ? String(body.rationale) : undefined });
      return json(s, 201);
    }
    if ((m = url.pathname.match(/^\/api\/strategies\/([\w-]+)\/benchmark$/))) {
      // Results from the internal research loop. Two independent wins are required before asking the owner.
      const s = await store.get<any>('strategies', m[1]); if (!s) return json({ error: 'no such strategy' }, 404);
      const benchmarks = [...s.benchmarks, { at: new Date().toISOString(), wins: !!body.wins, summary: String(body.summary ?? ''), run_url: body.run_url ?? null }];
      await store.update('strategies', s.id, { benchmarks });
      const wins = benchmarks.filter((b: any) => b.wins).length, losses = benchmarks.length - wins;
      const missionId = (await store.missions())[0]?.id ?? 'system';
      if (s.status === 'candidate' && wins >= 2 && wins > losses && (await evolution.autonomy()).strategy === 'auto' && !(await evolution.halted())) {
        await evolution.adoptStrategy(s.id, { wins, losses, benchmarks });
      } else if (s.status === 'candidate' && wins >= 2 && wins > losses && !(await store.list('approvals', "target_id=? AND status='pending'", [s.id])).length) {
        await store.requestApproval({ mission_id: missionId, kind: 'strategy_change', target_id: s.id, summary: `Adopt research strategy v${s.version} "${s.name}": won ${wins} of ${benchmarks.length} independent benchmark runs. ${s.rationale ?? ''}` });
      }
      if (losses >= 2 && losses >= wins) await store.update('strategies', s.id, { status: 'rejected' });
      return json({ ok: true, wins, losses });
    }
    if (url.pathname.startsWith('/api/evolution/') && await evolution.halted() && url.pathname !== '/api/evolution/rollback') return json({ error: 'emergency stop is on' }, 409);
    if (url.pathname.startsWith('/api/security/')) {
      // Owner only: machines are refused by their route allowlist before reaching here.
      const sid = who.kind === 'owner' ? who.sessionId : '';
      const audit = (action: string, target: string | null) => store.insert('audit', { id: `aud_${crypto.randomUUID()}`, actor: 'owner', action, target, detail: {}, created_at: new Date().toISOString() });
      if ((m = url.pathname.match(/^\/api\/security\/sessions\/([\w-]+)\/revoke$/))) { await sec.revokeSession(m[1]); await audit('session revoked', m[1]); return json({ ok: true }); }
      if (url.pathname === '/api/security/revoke-others') { await sec.revokeAllExcept(sid); await audit('all other sessions revoked', null); return json({ ok: true }); }
      if ((m = url.pathname.match(/^\/api\/security\/passkeys\/([\w-]+)\/revoke$/))) {
        try { await sec.revokePasskey(m[1]); await audit('passkey revoked', m[1]); return json({ ok: true }); } catch (e) { return json({ error: (e as Error).message }, 409); }
      }
      if (url.pathname === '/api/security/recovery-codes') return json({ recovery_codes: await sec.regenerateRecoveryCodes() });
      return json({ error: 'not found' }, 404);
    }
    if (url.pathname === '/api/settings') {
      // The owner's reading language: used for the UI default, Telegram notifications and everything missions write.
      const lang = body.ui_lang;
      if (lang !== 'ar' && lang !== 'en') return json({ error: 'ui_lang must be ar or en' }, 400);
      await store.setSystem('ui_lang', lang);
      for (const mi of await store.missions()) if (mi.policy.language !== lang) await store.update('missions', mi.id, { policy: { ...mi.policy, language: lang } });
      return json({ ok: true, ui_lang: lang });
    }
    if (url.pathname === '/api/autonomy') {
      // Owner only (the runner is refused above). The floor for architecture, permissions and spending is enforced in code.
      try { return json(await evolution.setAutonomy(body ?? {})); } catch (e) { return json({ error: (e as Error).message }, 400); }
    }
    if (url.pathname === '/api/evolution/radar') return json({ added: await evolution.addRadar(Array.isArray(body.items) ? body.items : []) });
    if (url.pathname === '/api/evolution/proposals') {
      const missionId = (await store.missions())[0]?.id ?? null;
      return json(await evolution.propose(body, missionId), 201);
    }
    if ((m = url.pathname.match(/^\/api\/evolution\/proposals\/([\w-]+)\/adopt$/))) {
      try { return json(await evolution.adopt(m[1], body.evidence ?? {})); } catch (e) { return json({ error: (e as Error).message }, 409); }
    }
    if (url.pathname === '/api/evolution/evals') { await evolution.recordEval(String(body.key), String(body.title), body.detail ?? {}, Number(body.score) || 0); return json({ ok: true }); }
    if (url.pathname === '/api/evolution/run') { await store.setSystem('evolution:last_run', JSON.stringify({ at: new Date().toISOString(), ...body })); await evolution.audit(actor, 'evolution run', null, body); return json({ ok: true }); }
    if (url.pathname === '/api/evolution/rollback') {
      try { return json(await evolution.rollback(actor, String(body.reason ?? 'requested'))); } catch (e) { return json({ error: (e as Error).message }, 409); }
    }
    if ((m = url.pathname.match(/^\/api\/approvals\/([\w-]+)$/))) {
      const ap = await store.get<any>('approvals', m[1]); if (!ap) return json({ error: 'no such approval' }, 404);
      if (ap.kind === 'evolution') {
        await store.update('approvals', ap.id, { status: body.approved ? 'approved' : 'denied', decided_at: new Date().toISOString(), note: body.note ?? null });
        await evolution.decideProposal(ap.target_id, !!body.approved);
        return json({ ok: true });
      }
      await store.emit(ap.mission_id, 'approval.decided', { approval_id: ap.id, approved: !!body.approved, note: body.note ?? null });
      await engine.tick(5);
      return json({ ok: true });
    }
    if ((m = url.pathname.match(/^\/api\/experiments\/([\w-]+)\/result$/))) {
      const ex = await store.get<any>('experiments', m[1]); if (!ex) return json({ error: 'no such experiment' }, 404);
      await store.emit(ex.mission_id, 'experiment.result', { experiment_id: ex.id, passed: !!body.passed, metric_value: body.metric_value, result: String(body.result ?? ''), source_url: body.source_url });
      return json({ ok: true, processed: await engine.tick(1) });
    }
    if (url.pathname.startsWith('/api/kernel/') || url.pathname === '/api/chat') {
      try {
        if (url.pathname === '/api/kernel/incidents') return json(await reportIncident(engine, body as any));
        if (url.pathname === '/api/kernel/requeue') return json(await requeueEvents(engine, Math.min(10, Number(body.limit) || 5), body.drill_only === true));
        if (url.pathname === '/api/kernel/drill') return json(await drill(engine, String(body.kind ?? '')));
        if (url.pathname === '/api/kernel/models') return json(body.action === 'benchmark' ? await benchmarkOne(store, env as any, String(body.provider ?? ''), String(body.model ?? '')) : await discoverModels(store, env as any));
        if (url.pathname === '/api/kernel/autonomy-test' && body.action === 'start_now') return json(await heartbeat(store, env.GH_DISPATCH_TOKEN as string | undefined, String(env.GH_REPO ?? 'Ahmed99ab/invention-os'), fetch, false, async () => { const c = await engine.sup.pool.candidates('engineer'); return (['research', 'code'] as const).every(k => c.some(m => mayReceive(m.family, k))); }));
        if (url.pathname === '/api/kernel/autonomy-test') {
          if (body.action === 'close' || body.action === 'abort') return json(await closeAutonomy(store, body.action === 'abort' ? `aborted: ${String(body.reason ?? 'harness fault')}` : String(body.reason ?? 'closed by the report')));
          if (body.action === 'results') return json(await recordAutonomyResults(store, body));
          if (body.action === 'selection' || body.action === 'certified') return json(await recordAutonomyNotice(store, body));
          const tests = (Array.isArray(body.tests) ? body.tests : String(body.tests ?? '').split(',')).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
          return json(await scheduleAutonomy(store, body.start_at ? String(body.start_at) : undefined, { tests: tests.length ? tests : undefined, pace: body.pace }));
        }
        if (url.pathname === '/api/kernel/patch') return json(await writePatch(engine, body as any));
        if (url.pathname === '/api/kernel/weaknesses') return json(await findWeaknesses(engine, evolution, { ...(await kernelContext(engine)), ...(body.external ? { external: body.external } : {}), ...(body.code ? { code: body.code } : {}) }));
        if (url.pathname === '/api/kernel/budget') { await store.setSystem('kernel:budget', JSON.stringify({ ...body, recorded_at: new Date().toISOString() }).slice(0, 4000)); return json({ ok: true }); }
        if (url.pathname === '/api/chat') return json(await chat(engine, evolution, body as any));
      } catch (e) { return json({ error: `${(e as Error).name}: ${(e as Error).message}`.slice(0, 500) }, 500); }
      return json({ error: 'not found' }, 404);
    }
    if (url.pathname === '/api/compute/benchmarks') {
      try {
        const reg = await registerBenchmarks(store, (body as any).benchmarks);
        return json((body as any).tools ? { ...reg, tools: await registerTools(store, (body as any).tools, (body as any).tools_available ?? {}) } : reg);
      }
      catch (e) { return json({ error: `${(e as Error).name}: ${(e as Error).message}`.slice(0, 500) }, 500); }
    }
    if (url.pathname === '/api/compute/plan') {
      const ms = body.mission ? [await store.mission(String(body.mission))].filter(Boolean) : (await store.missions()).filter((x: any) => x.status === 'active');
      const out = [];
      for (const mi of ms as any[]) {
        const lim = Math.min(3, Number(body.limit) || 2);
        try {
          let r;
          try { r = await planCompute(engine, mi, lim, geoFetch); }
          catch (e) { if (!(engine.opts.rollCycleOnCap && e instanceof BudgetExceeded && /^cycle call cap/.test(e.message) && await engine.rollCycle(mi, e.message))) throw e; r = await planCompute(engine, mi, lim, geoFetch); }
          out.push({ mission: mi.id, ...r });
        }
        catch (e) { out.push({ mission: mi.id, error: `${(e as Error).name}: ${(e as Error).message}`.slice(0, 500) }); await store.decide(mi.id, mi.cycle, 'compute_lab', 'planning failed', (e as Error).message); }
      }
      return json(out);
    }
    if (url.pathname === '/api/compute/acquisitions/plan') return json({ vetted: await vetRequests(engine, gatewayJson), install: await installPlan(engine) });
    if ((m = url.pathname.match(/^\/api\/compute\/acquisitions\/([\w.-]+)\/trial$/))) return json(await reportTrial(engine, m[1], body as any));
    if ((m = url.pathname.match(/^\/api\/compute\/studies\/([\w-]+)\/prepared$/))) return json(await studyPrepared(engine, m[1], body as any));
    if ((m = url.pathname.match(/^\/api\/compute\/([\w-]+)\/(iteration|final)$/))) {
      let r: any;
      try { r = m[2] === 'iteration' ? await computeIteration(engine, m[1], body) : await computeFinal(engine, m[1], body); }
      catch (e) { r = { error: `${(e as Error).name}: ${(e as Error).message}`.slice(0, 500), status: 500 }; }
      return json(r, r.status && r.error ? r.status : 200);
    }
    if (url.pathname === '/api/tick') return json({ processed: await engine.tick(Number(body.limit) || 5) });
    return json({ error: 'not found' }, 404);
  },

  // Kept for accounts with a free cron slot; this deployment uses the Ticker alarm below instead.
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext) { ctx.waitUntil(backgroundWork(env, new Date().getUTCMinutes() < 15)); },
};

/** The 15-minute background step: process due events, and hourly check adopted evolution changes. */
async function backgroundWork(env: Env, hourly: boolean) {
  const store = new Store(d1Adapter(env.DB));
  const { engine, evolution } = await engineFor(env, await allowlist(store));
  // Small batches keep each invocation inside free-plan CPU/subrequest limits.
  await engine.tick(4);
  // Regression guard for evolution changes: a newly adopted model that keeps failing is rolled back.
  if (hourly) await evolution.healthCheck().catch(e => console.log(`health check: ${(e as Error).message}`));
  // Every alarm: an open autonomy-test window advances; once an hour: the overdue-workflow check.
  const aiReady = async () => {   // an approved, not exhausted provider exists for research and for code
    const cands = await engine.sup.pool.candidates('engineer');
    return (['research', 'code'] as const).every(c => cands.some(m => mayReceive(m.family, c)));
  };
  await heartbeat(store, env.GH_DISPATCH_TOKEN as string | undefined, String(env.GH_REPO ?? 'Ahmed99ab/invention-os'), fetch, hourly, aiReady).catch(e => console.log(`heartbeat: ${(e as Error).message}`));
}

/**
 * Scheduler without cron triggers. The Workers Free plan allows 5 cron triggers per account and this account's are
 * in use, so a single SQLite-backed Durable Object (free plan) keeps an alarm that fires every 15 minutes. The next
 * alarm is set before the work runs, so a failing step never stops the schedule. The deploy arms it via /api/ticker.
 */
export class Ticker {
  constructor(private state: DurableObjectState, private env: Env) {}
  async fetch(): Promise<Response> {
    if (this.env.PAUSED === '1') { await this.state.storage.deleteAlarm(); return new Response(JSON.stringify({ paused: true }), { headers: { 'content-type': 'application/json' } }); }
    let at = await this.state.storage.getAlarm();
    if (at == null) { at = Date.now() + 30_000; await this.state.storage.setAlarm(at); }
    return new Response(JSON.stringify({ next_run: new Date(at).toISOString(), runs: (await this.state.storage.get<number>('runs')) ?? 0, last_run: (await this.state.storage.get<string>('last_run')) ?? null }), { headers: { 'content-type': 'application/json' } });
  }
  async alarm() {
    // Owner pause: remove the alarm entirely so the scheduler stops until it is re-armed after unpausing.
    if (this.env.PAUSED === '1') { await this.state.storage.deleteAlarm(); return; }
    // 15 minutes normally; every 5 minutes while research work is due (a small batch of research events runs in
    // between the full runs); every 3 minutes while a fast (accelerated) test window is open.
    const store = new Store(d1Adapter(this.env.DB));
    const every = await alarmMinutes(store).catch(() => 15);
    await this.state.storage.setAlarm(Date.now() + every * 60_000);
    const last = (await this.state.storage.get<string>('last_full')) ?? '1970-01-01';
    const full = Date.now() - Date.parse(last) >= 14 * 60_000;
    if (!full) {
      await heartbeat(store, this.env.GH_DISPATCH_TOKEN as string | undefined, String(this.env.GH_REPO ?? 'Ahmed99ab/invention-os'), fetch, false).catch(e => console.log(`heartbeat: ${(e as Error).message}`));
      if (await researchDue(store).catch(() => false)) {
        const { engine } = await engineFor(this.env, await allowlist(store));
        await engine.tick(3).catch(e => console.log(`research tick: ${(e as Error).message}`));
      }
      return;
    }
    const runs = ((await this.state.storage.get<number>('runs')) ?? 0) + 1;
    await this.state.storage.put({ runs, last_run: new Date().toISOString(), last_full: new Date().toISOString() });
    await backgroundWork(this.env, runs % 4 === 0);
  }
}
