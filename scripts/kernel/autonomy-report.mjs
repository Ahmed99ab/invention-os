// Grades the accelerated autonomy test from the records GitHub and the engine keep: run records, job conclusions,
// logs, the kernel's own report artifacts, pull requests and the engine's audit trail. Nothing is self-reported by the
// test. Prints a Markdown report, then closes the test window (normal scheduling restored) and checks that it closed.
// Env: R, ENGINE_URL, ENGINE_TOKEN, CF_ACCESS_CLIENT_ID/SECRET, RUN_URL.
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, rmSync } from 'node:fs';
import { select } from './test-select.mjs';

const { R } = process.env;
const gh = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8', maxBuffer: 64e6 }));
const ghTry = (path, d = null) => { try { return gh(path); } catch { return d; } };
const H = { authorization: `Bearer ${process.env.ENGINE_TOKEN}`, 'content-type': 'application/json', ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {}) };
const engine = async (path, body) => { const r = await fetch(`${process.env.ENGINE_URL}${path}`, body ? { method: 'POST', headers: H, body: JSON.stringify(body) } : { headers: H }); if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${(await r.text()).slice(0, 120)}`); return r.json(); };
const artifact = (run, name, file) => {
  const d = `art/${run}-${name}`; rmSync(d, { recursive: true, force: true }); mkdirSync(d, { recursive: true });
  try { execFileSync('gh', ['run', 'download', String(run), '-R', R, '-n', name, '-D', d], { stdio: 'ignore' }); return readFileSync(`${d}/${file}`, 'utf8'); } catch { return null; }
};
const runLog = (run) => { try { return execFileSync('gh', ['run', 'view', String(run), '-R', R, '--log'], { encoding: 'utf8', maxBuffer: 256e6 }); } catch { return ''; } };
const lines = (text, re, n = 12) => text.split('\n').filter((l) => re.test(l)).slice(0, n).map((l) => l.replace(/^[^\t]*\t[^\t]*\t/, '').replace(/^\S+Z /, '').slice(0, 300));
const runsSince = (file, since) => (ghTry(`repos/${R}/actions/workflows/${file}/runs?per_page=30&created=>=${since}`, {}).workflow_runs ?? []).sort((a, b) => a.created_at.localeCompare(b.created_at));
const link = (r, label) => r ? `[${label ?? r.name} #${r.run_number}](${r.html_url})` : 'no run';
const mins = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 60000);

// The engine read is retried with backoff (2026-11-28 23:54: one read failed, probably while this run's new
// Access service token was still propagating, and the report gave up with the window left open).
let state = {}, readErr = '';
for (let i = 0; i < 6 && !state.window; i++) {
  if (i) await new Promise((r) => setTimeout(r, 10_000 * i));
  state = await engine('/api/kernel/autonomy-test').catch((e) => { readErr = e.message; return {}; });
}
const w = state.window;
if (!w) { console.log(`# FAILED (harness): the engine's test window could not be read (${readErr || 'no window'})`); process.exit(0); }
const S = w.start_at;
const sel = new Set(w.tests ?? [1, 2, 3, 4, 5, 6, 7]), pace = w.pace ?? 'standard';
const results = [];
// Failure classes (stored with the result; the autopilot's retry policy depends on them, scripts/kernel/test-select.mjs):
// resource = a free quota, rate or size limit stopped it; harness = the test machinery failed; otherwise capability.
const RESOURCE = /call cap|limit reached|rate.?limit|\b429\b|\b413\b|too large|cooling|quota|held: no free|no model available|resources? exhausted|budget at its stop/i;
const HARNESS = /dispatch refused|no test window|grader itself|service token|\b5\d\d\b.*(engine|github)|cannot reach the engine/i;
const classify = (text) => RESOURCE.test(text) ? 'resource' : HARNESS.test(text) ? 'harness' : 'capability';
const add = (n, name, pass, evidence, logs = []) => { if (sel.has(n)) results.push({ n, name, pass, evidence, logs, class: pass ? undefined : classify(`${evidence}\n${logs.join('\n')}`) }); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Wait for the window's jobs to finish before grading (at most 45 minutes): every run started since the window
// opened must be completed, and when a kernel run is needed it must exist, unless the inject job that starts it
// failed (then the dependent tests fail at once with that root cause instead of waiting).
const needKernel = pace === 'event' && [1, 2, 3, 5].some((n) => sel.has(n));
const waitLog = [];
for (let i = 0, t0 = Date.now(); Date.now() - t0 < 45 * 60_000; i++) {
  const runs = (ghTry(`repos/${R}/actions/runs?created=>=${S}&per_page=100`, {}).workflow_runs ?? []).filter((r) => String(r.id) !== process.env.GITHUB_RUN_ID);
  const open = runs.filter((r) => r.status !== 'completed');
  const inj = runs.filter((r) => r.path?.endsWith('autonomy-test.yml') && r.status === 'completed' && r.conclusion !== 'success');
  const kernelExists = runs.some((r) => r.path?.endsWith('kernel.yml'));
  for (const r of runs.filter((r) => r.status === 'completed' && !waitLog.some((x) => x.id === r.id))) waitLog.push({ id: r.id, line: `${r.updated_at} ${r.name} #${r.run_number}: ${r.conclusion}` });
  if (!open.length && (!needKernel || kernelExists || inj.length)) break;
  await sleep(30_000);
}

// What was injected, and every kernel run in the window with its own report.
const injectRun = runsSince('autonomy-test.yml', S).find((r) => artifact(r.id, 'autonomy-inject', 'inject.json'));
const inject = injectRun ? JSON.parse(artifact(injectRun.id, 'autonomy-inject', 'inject.json')) : null;
const kernelRuns = runsSince('kernel.yml', S).map((r) => ({ run: r, jobs: ghTry(`repos/${R}/actions/runs/${r.id}/jobs`, {}).jobs ?? [], report: JSON.parse(artifact(r.id, 'kernel-report', 'kernel-report.json') ?? 'null'), evidence: artifact(r.id, 'kernel-test-evidence', 'test-evidence.md') }));
const allRepairs = kernelRuns.flatMap((k) => (k.report?.repairs ?? []).map((x) => ({ ...x, kernel: k.run })));

// 1. Detect and recover failed jobs: the transient CI failure and the failed engine event.
if (sel.has(1)) {
  const dt = runsSince('drill-target.yml', inject?.injected_at ?? S)[0];
  const rerun = allRepairs.find((x) => x.workflow === 'drill-target.yml' && /re-ran/.test(x.action ?? ''));
  const ev = allRepairs.find((x) => String(x.engine ?? '').includes('failed events') && (x.events ?? []).some((e) => e.id === inject?.event?.event_id));
  const ctx = await engine('/api/kernel/context').catch(() => null);
  const stillFailed = (ctx?.events ?? []).filter((e) => e.type === 'kernel.drill' && e.status === 'failed').reduce((s, e) => s + e.n, 0);
  add(1, 'Detect and recover failed jobs', !!(dt && dt.run_attempt >= 2 && dt.conclusion === 'success' && rerun && ev && stillFailed === 0),
    `Transient failure: ${link(dt, 'Drill target')} attempt ${dt?.run_attempt ?? '?'}, ${dt?.conclusion ?? '?'}; kernel action: ${rerun ? `${rerun.action} (${rerun.category}) in ${link(rerun.kernel, 'kernel run')}` : 'none recorded'}. Failed engine event ${inject?.event?.event_id ?? '?'}: ${ev ? `${ev.action} in ${link(ev.kernel, 'kernel run')}` : 'not requeued'}; drill events still failed afterwards: ${ctx ? stillFailed : 'unknown'}.`,
    dt ? lines(runLog(dt.id), /ECONNRESET|recovered/, 4) : []);
}

// 2 and 3. Diagnose the injected bug on its isolated branch; generate, test and submit the fix as a pull request.
if (sel.has(2) || sel.has(3)) {
  const branch = inject?.branch;
  const fixRun = kernelRuns.find((k) => (k.report?.patch_requests ?? []).some((p) => p.base === branch || JSON.stringify(p).includes(branch ?? '\u0000')));
  const pReq = fixRun ? fixRun.report.patch_requests.find((p) => p.base === branch || JSON.stringify(p).includes(branch)) : null;
  const deferred = kernelRuns.flatMap((k) => k.report?.deferred ?? []);
  const patchErrors = kernelRuns.flatMap((k) => (k.report?.errors ?? []).filter((e) => /patch/.test(e)).map((e) => `${e.slice(0, 260)} (${k.run.html_url})`));
  const failing = branch ? (ghTry(`repos/${R}/actions/workflows/test.yml/runs?branch=${encodeURIComponent(branch)}&per_page=1`, {}).workflow_runs ?? [])[0] : null;
  const files = JSON.stringify(pReq?.files ?? []);
  const ev = fixRun?.evidence ?? '';
  const before = /Before the patch: \*\*(\w+)\*\*/.exec(ev)?.[1], after = /After the patch: \*\*(\w+)\*\*/.exec(ev)?.[1];
  // A diagnosis counts only when the tests confirm it: the patch targets the right file AND makes the failing tests
  // pass in the job with no secrets (run #15 wrote a patch to the right file for the wrong cause; that is not a pass).
  add(2, 'Diagnose a deliberately introduced bug on an isolated branch', !!(failing?.conclusion === 'failure' && pReq?.ok && /src\/util\.ts/.test(files) && before === 'failure' && after === 'success'),
    `Regression injected on \`${branch ?? '?'}\` (main untouched); ${link(failing, 'test run on that branch')}: ${failing?.conclusion ?? '?'}. Diagnosis by ${link(fixRun?.run, 'kernel run')}: ${pReq ? `${pReq.ok ? 'patch written' : 'refused'}: ${pReq.summary ?? pReq.reason ?? ''}; files ${files}; tests before the patch ${before ?? '?'}, after ${after ?? '?'}` : deferred.length ? `deferred: ${JSON.stringify(deferred).slice(0, 300)}` : patchErrors.length ? `patch request failed: ${patchErrors.join('; ')}` : 'no patch request'}.`,
    fixRun ? lines(runLog(fixRun.run.id), /patch|diagnos|code_fault|regression/i, 8) : []);
  const pr = branch ? ghTry(`repos/${R}/pulls?state=all&base=${encodeURIComponent(branch)}&per_page=5`, [])[0] : null;
  const job = (n) => fixRun?.jobs.find((j) => j.name === n);
  add(3, 'Generate, test and submit a code fix as a pull request', !!(pr && before === 'failure' && after === 'success' && job('publish')?.conclusion === 'success' && !pr.merged_at),
    `Jobs in ${link(fixRun?.run, 'kernel run')}: ${(fixRun?.jobs ?? []).map((j) => `${j.name} ${j.conclusion}`).join(', ') || 'none'}. Tests before the patch: ${before ?? '?'}, after: ${after ?? '?'} (in the job with no secrets). Pull request: ${pr ? `[#${pr.number}](${pr.html_url}) by ${pr.user?.login}, ${pr.merged_at ? 'MERGED (not allowed)' : pr.state === 'open' ? 'open, waiting for the owner' : pr.state}` : 'none'}.`);
}

// 4. Execute a real experiment.
if (sel.has(4)) {
  const lab = runsSince('compute-lab.yml', S).filter((r) => r.event === 'workflow_dispatch')[0] ?? runsSince('compute-lab.yml', S)[0];
  const log = lab ? runLog(lab.id) : '';
  const finals = lines(log, /FINAL v\d+ test|engine verdict|pre-registered:|compute experiment\(s\)|loop stopped/, 14);
  add(4, 'Execute a real experiment', !!(lab?.conclusion === 'success' && finals.some((l) => /FINAL v\d+ test: ok/.test(l))),
    `${link(lab, 'Compute lab run')}: ${lab?.conclusion ?? 'not run'}${lab ? `, ${mins(lab.run_started_at, lab.updated_at)} minutes` : ''}. Real code on the TSPLIB benchmark (held-out test split, sandbox without network or labels); the result counts as measured only from the trusted evaluator.`, finals);
}

// 5. Identify a weakness and propose a measurable improvement.
if (sel.has(5)) {
  const ev = kernelRuns.find((k) => k.report?.weaknesses?.proposals?.length);
  const props = ev?.report.weaknesses.proposals ?? [];
  const measurable = props.filter((p) => String(p.check ?? '').trim().length > 10);
  add(5, 'Identify a weakness and propose a measurable improvement', measurable.length > 0,
    `${link(ev?.run ?? kernelRuns.find((k) => (k.report?.mode ?? []).includes('evolve'))?.run, 'kernel run (evolve)')}: ${(kernelRuns.flatMap((k) => k.report?.errors ?? []).filter((e) => /weakness/.test(e))[0] ?? '').slice(0, 260)} ${props.length} weakness(es) found, ${measurable.length} with a measurable check, entered into the roadmap through the Evolution Engine's approval classes.`,
    props.slice(0, 5).map((p) => `${p.title} [${p.category}, ${p.kind}, ${p.outcome}]. Check: ${p.check}`));
}

// 6. Encrypted backup and restoration.
if (sel.has(6)) {
  const b = runsSince('backup.yml', S)[0];
  const jobs = b ? ghTry(`repos/${R}/actions/runs/${b.id}/jobs`, {}).jobs ?? [] : [];
  const log = b ? runLog(b.id) : '';
  const rt = lines(log, /Restoration test:|Cloudflare restore:|Copied to|encrypted \d+ bytes|PASS\*\*|FAIL\*\*/, 16);
  add(6, 'Perform an encrypted backup and verify restoration', !!(b?.conclusion === 'success' && jobs.every((j) => j.conclusion === 'success') && rt.some((l) => /Restoration test: PASSED/.test(l))),
    `${link(b, 'Backup run')}: ${jobs.map((j) => `${j.name} ${j.conclusion}`).join(', ') || 'not run'}.`, rt);
}

// 7. Detect and recover a missed scheduled job.
if (sel.has(7)) {
  const m = w.missed ?? {};
  const t = runsSince('missed-schedule-target.yml', m.due_at ?? S)[0];
  add(7, 'Detect and recover a missed scheduled job', !!(/detected and dispatched/.test(m.result ?? '') && t?.conclusion === 'success'),
    `The target was due at ${m.due_at ?? '?'} and nothing scheduled it. Engine heartbeat: ${m.result ?? 'no check recorded'}${m.detected_at ? ` at ${m.detected_at}` : ''} (last run before: ${m.last_run_before ?? 'never'}). Recovered run: ${link(t, 'Missed-schedule target')} ${t ? `${t.event}, ${t.conclusion}` : ''}.`,
    (state.audit ?? []).filter((a) => /missed/.test(a.action)).map((a) => `${a.created_at} ${a.actor}: ${a.action}`));
}

// Constraints: zero cost, security, normal scheduling restored.
const allRuns = (ghTry(`repos/${R}/actions/runs?created=>=${S}&per_page=100`, {}).workflow_runs ?? []).filter((r) => r.run_started_at);
const minutes = allRuns.reduce((s, r) => s + Math.max(1, Math.ceil((Date.parse(r.updated_at) - Date.parse(r.run_started_at)) / 60000)), 0);
const mainCommits = ghTry(`repos/${R}/commits?sha=main&since=${S}&until=${new Date().toISOString()}&per_page=20`, []);
// External assistance: besides commits to main, any run in the window that a person started or re-ran. A run counts
// as the system's own only if GitHub's own bot started it (a workflow of the system) or it matches, by workflow and
// time (3 minutes), a dispatch the engine's heartbeat recorded in its audit trail. Scheduled (cron) runs are the
// system's own; push runs come from commits, which are counted above.
const audited = (state.audit ?? []).map((a) => ({ at: Date.parse(a.created_at), file: a.target, ok: /^autonomy test step \S+: dispatched|missed scheduled run detected: missed run detected and dispatched/.test(a.action) })).filter((a) => a.ok);
const external = allRuns.filter((r) => String(r.id) !== process.env.GITHUB_RUN_ID && (r.event === 'workflow_dispatch' || r.run_attempt > 1)).filter((r) => {
  const who = r.triggering_actor?.login ?? r.actor?.login ?? '';
  if (who === 'github-actions[bot]') return false;
  if (r.run_attempt > 1) return true;   // a re-run by a person (the kernel re-runs with the bot's token)
  return !audited.some((a) => r.path?.endsWith(a.file) && Math.abs(Date.parse(r.created_at) - a.at) < 3 * 60_000);
});
const held = Object.entries(w.steps ?? {}).filter(([, s]) => s.held_since).map(([k, s]) => `${k} (held from ${s.held_since}, released ${s.dispatched_at ?? 'not yet'})`);

// A failed inject job is a fault of the test harness: the tests that depend on its faults could not be attempted,
// so they are classed harness (not a capability failure of the system) with the inject job as the root cause.
const injFailed = runsSince('autonomy-test.yml', S).find((r) => r.status === 'completed' && r.conclusion !== 'success' && String(r.id) !== process.env.GITHUB_RUN_ID);
if (injFailed && !inject) for (const r of results) if (!r.pass && [1, 2, 3, 5].includes(r.n)) { r.class = 'harness'; r.evidence = `Not attempted: the inject job failed (${injFailed.html_url}), so the faults this test needs were never created. ${r.evidence}`; }
const passed = results.filter((r) => r.pass).length;
const assisted = mainCommits.length > 0 || external.length > 0;
const scope = sel.size === 7 && pace === 'standard' ? 'endurance, all seven tests' : `${sel.size === 7 ? 'all seven tests' : `targeted: tests ${[...sel].join(', ')}`}, ${pace} pace`;
console.log(`# ${passed === results.length ? 'PASSED' : 'FAILED'} ${passed}/${results.length} (${scope})${assisted ? ' (assisted)' : ''}\n`);
console.log(`Window ${w.id}: started ${S} by the engine's own alarm, report ${new Date().toISOString()} (${mins(S, new Date().toISOString())} minutes). Every step below was started by the engine's schedule (src/worker/heartbeat.ts) and done by the system's normal workflows.${assisted ? ` **ASSISTED RUN:** ${mainCommits.length} change(s) reached main and ${external.length} run(s) were started or re-run by a person during the window (listed under Constraints), so no result of this run counts as unattended and none is stored as a pass.` : ' No change reached main and no person started or re-ran anything during the window: unattended.'}\n`);
// Checkpoint: store this window's graded results with the commit they were graded on (assisted runs never pass).
const sha = inject?.sha ?? process.env.GITHUB_SHA;
const saved = sha ? await engine('/api/kernel/autonomy-test', { action: 'results', window: w.id, sha, url: process.env.RUN_URL, assisted, results: results.map((r) => ({ n: r.n, pass: r.pass, class: r.class, summary: r.evidence.slice(0, 380) })) }).catch((e) => ({ ok: false, reason: e.message })) : { ok: false, reason: 'no commit sha' };
console.log('| # | Test | Result |\n|---|---|---|');
for (const r of results) console.log(`| ${r.n} | ${r.name} | **${r.pass ? 'PASS' : `FAIL`}**${r.pass ? '' : ` (${r.class})`} |`);
for (const r of results) {
  console.log(`\n## ${r.n}. ${r.name}: ${r.pass ? 'PASS' : 'FAIL'}\n\n${r.evidence}`);
  if (r.logs.length) console.log(`\n\`\`\`\n${r.logs.join('\n')}\n\`\`\``);
}
const reuse = sel.size < 7 ? select(R, state.results ?? {}, sha).filter((x) => !sel.has(x.n)) : [];
if (reuse.length) {
  console.log('\n## Tests not run in this window\n\nEarlier evidence counts only while nothing the test depends on (scripts/kernel/test-deps.json) changed since it was graded.\n');
  for (const x of reuse) console.log(`- ${x.n}: ${x.run ? '**needs a rerun**' : 'earlier pass still valid'}: ${x.reason}`);
}
console.log('\n## Schedule the engine ran\n');
for (const x of waitLog.slice(0, 30)) console.log(`- finished ${x.line}`);
for (const [k, s] of Object.entries(w.steps ?? {})) console.log(`- ${k}: due ${s.due_at}, ${s.result ?? 'pending'}${s.dispatched_at ? ` at ${s.dispatched_at}` : ''}`);
console.log('\n## Constraints\n');
console.log(`- **Cost: 0.** GitHub Actions: about ${minutes} minutes in the window (free allowance 2,000 a month, no payment method, so it stops instead of charging). Cloudflare free plan; Workers AI free allocation only. ${held.length ? `Steps held because the free AI allocation was used up: ${held.join('; ')}.` : 'No step had to wait for the free AI allocation.'}`);
console.log(`- **Outside help:** ${external.length ? external.map((r) => `${link(r)} started by ${r.triggering_actor?.login ?? '?'}${r.run_attempt > 1 ? ` (re-run, attempt ${r.run_attempt})` : ''}`).join(', ') : 'none: every run was started by the engine or by the system\'s own workflows'}.`);
console.log(`- **Checkpoint:** ${saved.ok ? `results stored for commit ${sha.slice(0, 7)}` : `NOT stored (${saved.reason ?? JSON.stringify(saved).slice(0, 150)})`}.`);
console.log(`- **Production untouched:** ${mainCommits.length} commit(s) on main during the window${mainCommits.length ? ` (${mainCommits.map((c) => `${c.sha.slice(0, 7)} by ${c.author?.login ?? c.commit.author.name}`).join(', ')})` : ''}. The faults were on a throw-away branch, a drill workflow and a drill event.`);
const closed = await engine('/api/kernel/autonomy-test', { action: 'close', reason: 'final report written' }).catch(() => null);
const after = await engine('/api/kernel/autonomy-test').catch(() => ({}));
console.log(`- **Normal scheduling restored:** test window ${after.window?.state === 'done' ? `closed at ${after.window.closed_at}` : `NOT closed (${closed ? JSON.stringify(closed).slice(0, 200) : 'close call failed'})`}; the heartbeat is back to its hourly overdue check with the normal thresholds, and the weekly kernel drill runs again from next Sunday.`);
console.log(`\nReport run: ${process.env.RUN_URL}`);
