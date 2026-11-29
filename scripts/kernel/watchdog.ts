// Evolution Kernel watchdog. Runs on GitHub's schedule (kernel.yml), independent of the engine, the owner's
// computer and Claude Code. Each run:
//   1. measures GitHub Actions usage from the run records and records the budget state
//   2. inspects every workflow's latest runs: failed, stuck, or overdue
//   3. inspects the engine: reachable, scheduler heartbeat, failed events, stalled experiments
//   4. applies the fixed repair playbook within the bounds the engine's incident record allows
//   5. turns code faults it cannot repair by playbook into patch requests (written by the engine's Engineer,
//      tested later in a job with no secrets, published only if the guard and the tests pass)
//   6. once a day (or on request): the whole-system weakness finder, with external benchmarking, and one
//      development patch for the top patchable weakness
// It writes kernel-report.json and patch.json (if any) for the next jobs. It never pushes code.
import { execSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { LIMITS } from '../../src/kernel/constitution.js';
import { classifyCi } from './ci-taxonomy.js';

const GH = process.env.GITHUB_API_URL ?? 'https://api.github.com', REPO = process.env.GITHUB_REPOSITORY!, GHT = process.env.GITHUB_TOKEN!;
const ENGINE = process.env.ENGINE_URL!, ET = process.env.ENGINE_TOKEN!;
const MODE = (process.env.KERNEL_MODE ?? 'watch').split(',');
/** Workflows that exist only to fail on purpose for drills and the autonomy test. */
const DRILL_TARGETS = ['drill-target.yml'];
const SELF = new Set(['kernel.yml', 'kernel-drill.yml']);
const report: any = { started_at: new Date().toISOString(), mode: MODE, budget: null, checks: [], repairs: [], escalations: [], patch_requests: [], weaknesses: null, errors: [] };
const log = (...a: unknown[]) => console.log(...a);

async function gh(path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(path.startsWith('http') ? path : `${GH}/repos/${REPO}${path}`, { ...init, headers: { authorization: `Bearer ${GHT}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'invention-os-kernel', ...(init.headers ?? {}) } });
  if (r.status === 204) return {};
  const t = await r.text();
  if (!r.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path}: ${r.status} ${t.slice(0, 200)}`);
  try { return JSON.parse(t); } catch { return t; }
}
const engineHeaders = () => ({ authorization: `Bearer ${ET}`, 'content-type': 'application/json', 'user-agent': 'invention-os-kernel',
  ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET ?? '' } : {}) });
async function engine(path: string, body?: unknown): Promise<any> {
  // A 5xx is retried twice (10 s, 20 s): a backup's D1 export makes the database unavailable for about 20 seconds.
  let r!: Response;
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise((res) => setTimeout(res, 10_000 * i));
    r = await fetch(`${ENGINE}${path}`, body === undefined ? { headers: engineHeaders() } : { method: 'POST', headers: engineHeaders(), body: JSON.stringify(body) });
    if (r.status < 500) break;
  }
  const j: any = await r.json().catch(() => ({ error: `non-JSON reply ${r.status}` }));
  if (!r.ok || j?.error) throw new Error(`engine ${path}: ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
  return j;
}
async function incident(signature: string, source: string, category: string, outcome: string, action?: string, detail?: Record<string, unknown>) {
  try {
    const r = await engine('/api/kernel/incidents', { signature, source, category, outcome, action, detail });
    if (typeof r?.may_repair !== 'boolean') throw new Error(`unexpected incident reply ${JSON.stringify(r).slice(0, 120)}`);
    return r;
  }
  catch (e) { report.errors.push(`incident record failed: ${(e as Error).message}`); return { may_repair: false, status: 'unrecorded' }; }
}

// ---------------------------------------------------------------- 1. budget, measured from the run records
async function budget() {
  const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
  let minutes = 0, runs = 0, page = 1;
  for (;;) {
    const r = await gh(`/actions/runs?created=>=${start.toISOString().slice(0, 10)}&per_page=100&page=${page}`);
    for (const w of r.workflow_runs ?? []) {
      if (!w.run_started_at) continue;
      const end = w.status === 'completed' ? Date.parse(w.updated_at) : Date.now();
      minutes += Math.max(1, Math.ceil((end - Date.parse(w.run_started_at)) / 60000));   // GitHub rounds each job up to a minute
      runs++;
    }
    if ((r.workflow_runs ?? []).length < 100 || page >= 20) break;
    page++;
  }
  const day = new Date().getUTCDate(), days = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 0)).getUTCDate();
  const projected = Math.round(minutes / Math.max(1, day - 1 + new Date().getUTCHours() / 24) * days);
  const fraction = minutes / LIMITS.actionsMinutesPerMonth;
  const level = fraction >= LIMITS.stopAt ? 'stop' : fraction >= LIMITS.throttleAt || projected >= LIMITS.actionsMinutesPerMonth ? 'throttle' : 'normal';
  report.budget = { month_start: start.toISOString(), runs, minutes_used_estimate: minutes, limit: LIMITS.actionsMinutesPerMonth, fraction: +fraction.toFixed(3), projected_month: projected, level,
    note: 'Estimated from run durations, each rounded up to a minute (GitHub bills per job, so the estimate is conservative for one-job workflows). Cloudflare free plan and GitHub without a payment method stop at limits instead of charging.' };
  try { await engine('/api/kernel/budget', report.budget); } catch (e) { report.errors.push((e as Error).message); }
  log('budget', report.budget);
}

// ---------------------------------------------------------------- 2. workflows
async function workflows(codeFaults: any[]) {
  const wfs = (await gh('/actions/workflows')).workflows.filter((w: any) => w.state === 'active');
  for (const w of wfs) {
    const file = w.path.split('/').pop();
    if (SELF.has(file)) continue;
    const branchFilter = MODE.includes('drill') ? '' : '&branch=main';
    const runs = (await gh(`/actions/workflows/${w.id}/runs?per_page=5${branchFilter}`)).workflow_runs ?? [];
    const latest = runs.find((r: any) => r.status === 'completed') ?? null;
    const active = runs.find((r: any) => r.status !== 'completed');
    // Stuck: running far longer than any of our jobs may (150 minutes plus margin).
    if (active && Date.now() - Date.parse(active.run_started_at ?? active.created_at) > 190 * 60000) {
      const sig = `${file}|stuck`;
      const inc = await incident(sig, file, 'resource.stuck', 'seen', 'cancel', { run: active.html_url });
      if (inc.may_repair) { await gh(`/actions/runs/${active.id}/cancel`, { method: 'POST' }); await incident(sig, file, 'resource.stuck', 'repaired', 'cancelled the stuck run', { run: active.html_url }); report.repairs.push({ workflow: file, action: 'cancelled stuck run', run: active.html_url }); }
      else report.escalations.push({ workflow: file, signature: sig, status: inc.status });
    }
    report.checks.push({ workflow: file, latest: latest ? { conclusion: latest.conclusion, at: latest.updated_at, branch: latest.head_branch, attempt: latest.run_attempt, url: latest.html_url } : null });
    if (!latest) continue;
    if (latest.conclusion === 'success') {
      // A success closes any open incident of this workflow.
      try {
        const sameBranch = (sig: string) => { const p = sig.split('|'); return p.length < 3 || p[1] === latest.head_branch; };   // a pass on main does not close a failure on another branch
        const open = (await engine('/api/kernel/incidents')).filter((i: any) => i.source === file && ['open', 'repairing'].includes(i.status) && sameBranch(i.signature));
        for (const i of open) { await incident(i.signature, file, i.category, 'resolved', 'next run succeeded', { run: latest.html_url }); report.repairs.push({ workflow: file, action: 'confirmed recovered', run: latest.html_url }); }
      } catch (e) { report.errors.push((e as Error).message); }
      continue;
    }
    if (!['failure', 'timed_out'].includes(latest.conclusion)) continue;
    if (Date.now() - Date.parse(latest.updated_at) > 3 * 86400_000) continue;   // old news; a newer run will tell
    const jobs = (await gh(`/actions/runs/${latest.id}/jobs`)).jobs ?? [];
    const failedJob = jobs.find((j: any) => j.conclusion === 'failure' || j.conclusion === 'timed_out');
    let logText = '';
    if (failedJob) { try { logText = String(await gh(`/actions/jobs/${failedJob.id}/logs`)); } catch (e) { logText = `could not read log: ${(e as Error).message}`; } }
    const c = classifyCi(logText, latest.conclusion);
    // A drill target fails on purpose every time it is used; each injected failure is its own incident, so drills do
    // not add up to a "recurring fault" escalation meant for real workflows (2026-11-29: escalated after a day of drills).
    const sig = `${file}|${latest.head_branch}|${c.category}|${c.signature}${DRILL_TARGETS.includes(file) ? `|run ${latest.id}` : ''}`;
    const inc = await incident(sig, file, c.category, 'seen', undefined, { run: latest.html_url, error: c.excerpt });
    const entry = { workflow: file, branch: latest.head_branch, run: latest.html_url, category: c.category, signature: c.signature, incident: inc.status };
    if (!inc.may_repair) { report.escalations.push(entry); continue; }
    if (c.repair === 'rerun' && latest.run_attempt < 3) {
      await gh(`/actions/runs/${latest.id}/rerun-failed-jobs`, { method: 'POST' });
      await incident(sig, file, c.category, 'repaired', `re-ran failed jobs (attempt ${latest.run_attempt + 1})`, { run: latest.html_url });
      report.repairs.push({ ...entry, action: `re-ran failed jobs (attempt ${latest.run_attempt + 1})` });
    } else if (c.repair === 'code') {
      codeFaults.push({ ...entry, log: c.excerpt, files: c.files, sha: latest.head_sha, regression: await regression(w.id, latest) });
    } else {
      await incident(sig, file, c.category, 'failed', 'no safe automatic repair; escalated', { run: latest.html_url });
      report.escalations.push({ ...entry, reason: c.repair === 'escalate' ? c.reason : 'retries used up' });
    }
  }
}

// What changed since this workflow last passed on main: the most informative diagnosis of a regression.
async function regression(workflowId: number, failing: any) {
  try {
    const green = ((await gh(`/actions/workflows/${workflowId}/runs?branch=main&status=success&per_page=1`)).workflow_runs ?? [])[0];
    if (!green || green.head_sha === failing.head_sha) return null;
    const sh = (c: string) => execSync(c, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    sh(`git fetch --no-tags --quiet origin ${green.head_sha} ${failing.head_sha}`);
    const files = sh(`git diff --name-only ${green.head_sha} ${failing.head_sha}`).split('\n').filter(Boolean);
    const diff = sh(`git diff --unified=3 ${green.head_sha} ${failing.head_sha} -- ${files.filter(f => !f.startsWith('.github/')).slice(0, 8).join(' ')}`).slice(0, 8000);
    return { last_green: green.head_sha, last_green_run: green.html_url, changed_files: files, diff };
  } catch (e) { report.errors.push(`regression diff: ${(e as Error).message.slice(0, 200)}`); return null; }
}

// ---------------------------------------------------------------- 3. engine
async function engineChecks() {
  let state = null;
  for (let i = 0; i < 3 && !state; i++) { try { state = await engine('/api/kernel/context'); } catch (e) { if (i === 2) report.errors.push((e as Error).message); else await new Promise(r => setTimeout(r, 5000)); } }
  if (!state) {
    const sig = 'engine|unreachable';
    const inc = await incident(sig, 'engine', 'resource.unreachable', 'seen');
    if (inc.may_repair) {
      await gh('/actions/workflows/deploy.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
      report.repairs.push({ engine: 'unreachable', action: 'redeploy dispatched' });
    } else report.escalations.push({ engine: 'unreachable', signature: sig });
    return;
  }
  report.checks.push({ engine: 'reachable', events: state.events, stale_experiments: state.stale_running_experiments.length });
  report.model_cooldowns = state.model_cooldowns ?? [];
  // Scheduler heartbeat. Reading /api/ticker re-arms the alarm if it is missing (the playbook repair).
  const t = await engine('/api/ticker');
  const lag = t.last_run ? (Date.now() - Date.parse(t.last_run)) / 60000 : Infinity;
  report.checks.push({ scheduler: t.scheduler, last_run: t.last_run, next_run: t.next_run, lag_minutes: Math.round(lag) });
  if (lag > 45) {
    const inc = await incident('engine|scheduler-stalled', 'engine', 'resource.stalled', 'seen', undefined, { last_run: t.last_run });
    if (inc.may_repair) { await incident('engine|scheduler-stalled', 'engine', 'resource.stalled', 'repaired', 're-armed the scheduler alarm', { next_run: t.next_run }); report.repairs.push({ engine: 'scheduler stalled', action: 're-armed', next_run: t.next_run }); }
    else report.escalations.push({ engine: 'scheduler stalled' });
  } else await incident('engine|scheduler-stalled', 'engine', 'resource.stalled', 'resolved').catch(() => {});
  // Failed events: requeue once (the engine refuses a second retry of the same event). Injected drill events only
  // are their own incident per run, so repeated drills never count as a recurring engine fault.
  const failedEv = (state.events ?? []).filter((e: any) => e.status === 'failed');
  const drillFailed = failedEv.filter((e: any) => e.type === 'kernel.drill').reduce((n: number, e: any) => n + e.n, 0);
  if (drillFailed) {
    const dSig = `engine|failed-events|drill|${process.env.GITHUB_RUN_ID ?? Date.now()}`;
    await incident(dSig, 'engine', 'implementation.crash', 'seen', undefined, { failed: drillFailed });
    const r = await engine('/api/kernel/requeue', { limit: 5, drill_only: true });
    await incident(dSig, 'engine', 'implementation.crash', 'repaired', `requeued ${r.requeued}, processed ${r.processed}`, r);
    if (r.processed >= r.requeued) await incident(dSig, 'engine', 'implementation.crash', 'resolved', 'drill events requeued and processed');
    report.repairs.push({ engine: `${drillFailed} failed events (drill)`, action: `requeued ${r.requeued}, processed ${r.processed}`, events: r.events });
  }
  const failed = failedEv.filter((e: any) => e.type !== 'kernel.drill').reduce((n: number, e: any) => n + e.n, 0);
  const evSig = 'engine|failed-events';
  if (failed) {
    const inc = await incident(evSig, 'engine', 'implementation.crash', 'seen', undefined, { failed });
    if (inc.may_repair) {
      const r = await engine('/api/kernel/requeue', { limit: 5 });
      await incident(evSig, 'engine', 'implementation.crash', 'repaired', `requeued ${r.requeued}, processed ${r.processed}`, r);
      report.repairs.push({ engine: `${failed} failed events`, action: `requeued ${r.requeued}, processed ${r.processed}`, events: r.events });
    } else report.escalations.push({ engine: `${failed} failed events` });
  } else await incident('engine|failed-events', 'engine', 'implementation.crash', 'resolved');
  if (state.stale_running_experiments.length) {
    const inc = await incident('engine|stalled-experiments', 'engine', 'resource.stalled', 'seen', undefined, { ids: state.stale_running_experiments.map((e: any) => e.id) });
    if (inc.may_repair && report.budget?.level === 'normal') {
      await gh('/actions/workflows/compute-lab.yml/dispatches', { method: 'POST', body: JSON.stringify({ ref: 'main', inputs: { plan: '0' } }) });
      await incident('engine|stalled-experiments', 'engine', 'resource.stalled', 'repaired', 'dispatched the compute lab to resume them');
      report.repairs.push({ engine: `${state.stale_running_experiments.length} stalled experiments`, action: 'compute lab dispatched' });
    }
  }
  return state;
}

// ---------------------------------------------------------------- 5. patch requests
const tree = () => execSync('git ls-files', { encoding: 'utf8' }).split('\n').filter(Boolean);
// File contents at the commit the patch will be based on (the failing commit for a repair, main otherwise).
function readFiles(paths: string[], ref?: string) {
  const at = (p: string) => { try { return ref ? execSync(`git show ${ref}:${p}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4e6 }) : existsSync(p) ? readFileSync(p, 'utf8') : null; } catch { return null; } };
  return [...new Set(paths)].map(p => ({ path: p, content: at(p) })).filter((f): f is { path: string; content: string } => f.content !== null).slice(0, 6).map(f => ({ ...f, content: f.content.slice(0, 20000) }));
}
/** Type-checks a written patch in this checkout without running any of it (tsc only reads the code; the tests run
 *  later in the job with no secrets). Returns the compiler errors, or '' when it compiles. The original files are
 *  restored either way. */
function typecheck(files: { path: string; content: string }[], _ref?: string): string {
  const orig = files.map((f) => ({ path: f.path, had: existsSync(f.path), content: existsSync(f.path) ? readFileSync(f.path, 'utf8') : '' }));
  try {
    for (const f of files) writeFileSync(f.path, f.content);
    try { execSync('npx tsc --noEmit -p .', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 }); return ''; }
    catch (e: any) { return `${e.stdout ?? ''}${e.stderr ?? ''}`.split('\n').filter((l) => /error TS/.test(l)).slice(0, 15).join('\n') || 'type check failed'; }
  } finally {
    for (const o of orig) { if (o.had) writeFileSync(o.path, o.content); else { try { execSync(`rm -f -- '${o.path.replace(/'/g, '')}'`); } catch { /* ignore */ } } }
  }
}

async function requestPatch(kind: 'repair' | 'development', goal: string, diagnosis: string, evidence: string, files: string[], meta: Record<string, unknown>) {
  if (report.patch_requests.length >= 1) return;   // one patch per run; LIMITS.patchesPerDay is enforced by the schedule and the engine's daily call cap
  try {
    const src = readFiles(files, meta.sha as string | undefined);
    let p = await engine('/api/kernel/patch', { kind, goal, diagnosis, evidence, files: src, tree: tree() });
    // Self-check: a patch that does not even compile is sent back once with the compiler's errors (targeted run #16:
    // the right diagnosis, but the rewritten file had syntax errors). Bounded: one correction per run.
    const errs = p.ok && (p.files ?? []).some((f: any) => /\.ts$/.test(f.path)) ? typecheck(p.files, meta.sha as string | undefined) : '';
    if (errs) {
      log('patch does not compile; asking once for a corrected version', errs);
      const first = p;
      p = await engine('/api/kernel/patch', { kind, goal, diagnosis: `${diagnosis}\nYOUR PREVIOUS PATCH DID NOT COMPILE. Keep the diagnosis if it is right, fix the code. Compiler errors:\n${errs}`, evidence: `PREVIOUS PATCH (${first.summary ?? ''}):\n${JSON.stringify(first.files).slice(0, 5000)}\n\n${evidence}`, files: src, tree: tree() });
      const again = p.ok ? typecheck(p.files, meta.sha as string | undefined) : '';
      report.patch_self_check = { first_errors: errs, corrected: p.ok && !again, second_errors: again || null };
      if (again) p = { ...p, ok: false, reason: `the corrected patch still does not compile: ${again.slice(0, 300)}` };
    }
    report.patch_requests.push({ kind, goal, ok: p.ok, reason: p.reason, refused: p.refused, summary: p.summary, test: p.test, files: (p.files ?? []).map((f: any) => f.path), self_check: report.patch_self_check ?? null });
    if (p.ok) writeFileSync('patch.json', JSON.stringify({ kind, goal, diagnosis, ...p, ...meta }, null, 1));
  } catch (e) {
    const msg = (e as Error).message;
    // The free model allocation is shared with research; when it is used up the patch waits for the reset and the
    // next run asks again (the incident stays open, no repair attempt is spent).
    if (/cooling down|quota/.test(msg)) report.deferred = [...(report.deferred ?? []), { kind, goal, reason: 'free model allocation exhausted; retried on the next run after it resets', cooldowns: report.model_cooldowns ?? null }];
    else report.errors.push(`patch request failed: ${msg}`);
  }
}

// ---------------------------------------------------------------- 6. weakness finder and global benchmarking
async function external() {
  // Public, licence-respecting metadata only (names, descriptions, licences, activity): no code is copied.
  const topics = ['autonomous research agent', 'ai scientist automated discovery', 'automated machine learning experiment tracking', 'llm agent self-improving', 'animal re-identification'];
  const out: any[] = [];
  for (const q of topics) {
    try {
      const r = await gh(`${GH}/search/repositories?q=${encodeURIComponent(q)}&sort=stars&per_page=4`);
      for (const it of r.items ?? []) out.push({ topic: q, repo: it.full_name, url: it.html_url, stars: it.stargazers_count, license: it.license?.spdx_id ?? null, pushed_at: it.pushed_at, description: String(it.description ?? '').slice(0, 200) });
    } catch (e) { report.errors.push(`benchmark search ${q}: ${(e as Error).message}`); }
  }
  return out;
}
function codeMetrics() {
  const files = tree();
  const ts = files.filter(f => f.endsWith('.ts') && f.startsWith('src/'));
  const big = ts.map(f => ({ f, lines: readFileSync(f, 'utf8').split('\n').length })).sort((a, b) => b.lines - a.lines).slice(0, 8);
  const tests = files.filter(f => f.startsWith('test/')).map(f => (readFileSync(f, 'utf8').match(/^test\(/gm) ?? []).length).reduce((a, b) => a + b, 0);
  const todo = execSync(`git grep -n -I -E "TODO|FIXME|XXX" -- src scripts lab || true`, { encoding: 'utf8' }).split('\n').filter(Boolean).slice(0, 15);
  return { source_files: ts.length, largest_files: big, test_cases: tests, todo_markers: todo, workflows: files.filter(f => f.startsWith('.github/workflows/')).length, dashboard_kb: existsSync('dashboard/index.src.html') ? Math.round(readFileSync('dashboard/index.src.html', 'utf8').length / 1024) : null };
}
async function weaknesses() {
  const ext = await external();
  const code = codeMetrics();
  report.external_benchmark = ext;
  try {
    const w = await engine('/api/kernel/weaknesses', { external: ext, code });
    report.weaknesses = w;
    log('weaknesses', JSON.stringify(w).slice(0, 1500));
    const pick = (w.proposals ?? []).find((p: any) => p.patchable && p.outcome !== 'rejected' && p.outcome !== 'dropped' && (p.files ?? []).length);
    // One patch per run: a repair found earlier in this run comes first; the weaknesses are still recorded.
    if (pick && !existsSync('patch.json')) await requestPatch('development', pick.title, `Weakness found by the kernel's self-assessment (${pick.category}). Measurable check: ${pick.check}`, '', pick.files, { proposal_id: pick.id, base: 'main' });
  } catch (e) { report.errors.push(`weakness finder: ${(e as Error).message}`); }
}

// ---------------------------------------------------------------- self-improvement trial (mode "improve")
// The unattended self-improvement experiment: the kernel reads how its own patch writer failed on the last hidden
// evaluation (failure categories only; the tasks themselves are discarded and never reused) and proposes a change
// to its patch writer. Nobody writes or chooses the change for it. The change goes through the normal test job,
// the publisher opens a pull request, and the measured-gain gate judges it on fresh hidden tasks.
async function improve() {
  const prof = await engine('/api/kernel/eval-profile');
  report.improve = { profile: prof };
  if (!prof?.scored) { report.errors.push('self-improvement: no scored evaluation yet to learn from'); return; }
  const lines = Object.entries(prof.failures ?? {}).map(([k, n]) => `- ${n}x ${k}`).join('\n');
  const notes = (prof.examples ?? []).map((e: string) => `- ${e}`).join('\n');
  await requestPatch('development',
    'Raise the fix rate of the Evolution Kernel\'s own patch writer (writePatch / writePatchSized in src/kernel/kernel.ts, JSON reading in src/agents/roles.ts) on bugs it has never seen.',
    `Measured on hidden tasks (fresh small bugs that the tests catch; the writer gets the failing test output and two candidate files, one of them a decoy): fixed ${prof.fixed}/${prof.scored} in the latest run${prof.history ? `; earlier runs: ${prof.history}` : ''}. How the misses failed:\n${lines}\nExamples of failure messages:\n${notes}\nChange the patch writer so these failure modes happen less (for example: how edits are requested, matched or retried, how the right file is chosen, how compile errors are avoided). It will be judged by the measured-gain gate on fresh hidden tasks against the current version, so only a real improvement passes. Keep the change small; do not add file, network, process or environment access.`,
    '', ['src/kernel/kernel.ts', 'src/agents/roles.ts'], { base: 'main', experiment: 'self-improvement', trial: process.env.IMPROVE_TRIAL ?? null });
}

// ---------------------------------------------------------------- run
const codeFaults: any[] = [];
try { await budget(); } catch (e) { report.errors.push(`budget: ${(e as Error).message}`); }
if (report.budget?.level === 'stop') { log('Budget at its stop line: only monitoring runs; no repairs that start new jobs.'); }
try { await workflows(codeFaults); } catch (e) { report.errors.push(`workflows: ${(e as Error).message}`); }
try { await engineChecks(); } catch (e) { report.errors.push(`engine: ${(e as Error).message}`); }
if (report.budget?.level !== 'stop') {
  // One patch per run. In a drill the fault the drill injected comes first: otherwise an unrelated older fault takes
  // the run's only patch and the drill is never diagnosed (targeted run #24, 2026-11-29: the patch went to a
  // compute-lab failure and the drill branch got "no patch request"). Outside a drill the order is unchanged.
  // A self-improvement trial takes the run's one patch; failures found in the same run are still recorded and escalated.
  if (MODE.includes('improve')) { try { await improve(); } catch (e) { report.errors.push(`self-improvement: ${(e as Error).message}`); } codeFaults.length = 0; }
  if (MODE.includes('drill')) codeFaults.sort((a, b) => Number(/^drill\//.test(b.branch)) - Number(/^drill\//.test(a.branch)));
  for (const f of codeFaults.slice(0, 1)) {
    const changed = (f.regression?.changed_files ?? []).filter((p: string) => /^(src|lab|scripts|test)\//.test(p));
    // The diff goes first: when a free model's request limit forces the compact retry, the evidence is cut from the
    // end, and the change that broke the run is worth more than the rest of the log (targeted run #15, 2026-11-28).
    const evidence = `${f.regression ? `CHANGES SINCE THE LAST PASSING RUN ON MAIN (${f.regression.last_green_run}):\n${f.regression.diff}` : 'No earlier passing run to compare with.'}\n\nFAILING LOG:\n${f.log}`;
    await requestPatch('repair', `Make the failing "${f.workflow}" run on branch ${f.branch} pass by fixing the cause in the source code. Do not edit or weaken tests.`, `${f.category}: ${f.signature}`, evidence, [...changed, ...f.files], { incident_signature: `${f.workflow}|${f.branch}|${f.category}|${f.signature}`, base: f.branch, failing_run: f.run, sha: f.sha });
  }
  if (MODE.includes('evolve')) await weaknesses();
}
// Escalation: one open GitHub issue collects everything the kernel will not repair on its own.
if (report.escalations.length) {
  try {
    const body = `The Evolution Kernel stopped repairing these and needs you:\n\n${report.escalations.map((e: any) => `- ${e.workflow ?? e.engine}: ${e.category ?? ''} ${e.signature ?? ''} ${e.reason ?? ''} ${e.run ?? ''}`).join('\n')}\n\nRun: ${process.env.RUN_URL ?? ''}`;
    const open = (await gh(`/issues?state=open&labels=kernel-escalation`)) as any[];
    if (open.length) {
      // Only what is new: an escalation already reported in the open issue is not repeated every run.
      const seen = [open[0].body ?? '', ...((await gh(`/issues/${open[0].number}/comments?per_page=100`)) as any[]).map(c => c.body ?? '')].join('\n');
      const fresh = report.escalations.filter((e: any) => !seen.includes(`${e.workflow ?? e.engine}: ${e.category ?? ''} ${e.signature ?? ''}`));
      if (fresh.length) await gh(`/issues/${open[0].number}/comments`, { method: 'POST', body: JSON.stringify({ body: `${fresh.map((e: any) => `- ${e.workflow ?? e.engine}: ${e.category ?? ''} ${e.signature ?? ''} ${e.reason ?? ''} ${e.run ?? ''}`).join('\n')}\n\nRun: ${process.env.RUN_URL ?? ''}` }) });
    } else await gh('/issues', { method: 'POST', body: JSON.stringify({ title: 'Evolution Kernel needs you', body, labels: ['kernel-escalation'] }) });
  } catch (e) { report.errors.push(`escalation issue: ${(e as Error).message}`); }
}
report.finished_at = new Date().toISOString();
writeFileSync('kernel-report.json', JSON.stringify(report, null, 1));
const md = [`## Evolution Kernel ${report.finished_at}`, `Budget: ${report.budget ? `${report.budget.minutes_used_estimate}/${report.budget.limit} min (${Math.round(report.budget.fraction * 100)}%), projected ${report.budget.projected_month}, level ${report.budget.level}` : 'unknown'}`,
  `### Repairs (${report.repairs.length})`, ...report.repairs.map((r: any) => `- ${JSON.stringify(r)}`), `### Escalations (${report.escalations.length})`, ...report.escalations.map((r: any) => `- ${JSON.stringify(r)}`),
  `### Patch requests`, ...report.patch_requests.map((r: any) => `- ${JSON.stringify(r)}`), `### Deferred`, ...(report.deferred ?? []).map((r: any) => `- ${JSON.stringify(r)}`), `Model cooldowns: ${JSON.stringify(report.model_cooldowns ?? [])}`, `### Weaknesses`, ...((report.weaknesses?.proposals ?? []).map((p: any) => `- [${p.category}] ${p.title} → ${p.outcome}`)), `### Errors`, ...report.errors.map((e: string) => `- ${e}`)].join('\n');
if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n', { flag: 'a' });
log(md);
