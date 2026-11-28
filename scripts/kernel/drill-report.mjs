// Grades a kernel drill from the records GitHub and the engine keep (nothing is self-reported by the drill).
// Env: R, KERNEL_RUN, DRILL_BRANCH, INJECTED_AT, ENGINE_URL, ENGINE_TOKEN, CF_ACCESS_CLIENT_ID/SECRET, RUN_URL.
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
const { R, KERNEL_RUN, DRILL_BRANCH, INJECTED_AT } = process.env;
const gh = (path) => JSON.parse(execFileSync('gh', ['api', path], { encoding: 'utf8' }));
const ok = (b) => (b ? 'PASS' : 'FAIL');
const results = [];
let report = null;
try {
  mkdirSync('kr', { recursive: true });
  execFileSync('gh', ['run', 'download', String(KERNEL_RUN), '-R', R, '-n', 'kernel-report', '-D', 'kr'], { stdio: 'ignore' });
  report = JSON.parse(readFileSync('kr/kernel-report.json', 'utf8'));
} catch (e) { /* graded as missing below */ }
const kernelRun = KERNEL_RUN ? gh(`repos/${R}/actions/runs/${KERNEL_RUN}`) : null;
const jobs = KERNEL_RUN ? gh(`repos/${R}/actions/runs/${KERNEL_RUN}/jobs`).jobs : [];
const job = (n) => jobs.find((j) => j.name === n);

// 1. Transient CI failure: the Drill target run must have been re-run by the kernel and passed.
const dt = gh(`repos/${R}/actions/workflows/drill-target.yml/runs?per_page=1&created=>=${INJECTED_AT}`).workflow_runs?.[0];
const rerun = (report?.repairs ?? []).find((r) => r.workflow === 'drill-target.yml');
results.push({ name: 'Transient CI failure re-run and recovered', pass: !!(dt && dt.run_attempt >= 2 && dt.conclusion === 'success' && rerun),
  evidence: dt ? `[Drill target run](${dt.html_url}): attempt ${dt.run_attempt}, ${dt.conclusion}. Kernel action: ${rerun ? rerun.action + ` (${rerun.category})` : 'none recorded'}` : 'Drill target run not found' });

// 2. Failed engine event: requeued and processed by the kernel.
let inj = null; try { inj = JSON.parse(readFileSync('inject2.json', 'utf8')); } catch {}
const req = (report?.repairs ?? []).find((r) => String(r.engine ?? '').includes('failed events'));
const evOk = !!(req && (req.events ?? []).some((e) => e.id === inj?.event_id && /requeued|cleared|done/.test(String(e.action ?? e.status ?? ''))));
let ctx = null;
try {
  const h = { authorization: `Bearer ${process.env.ENGINE_TOKEN}`, ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {}) };
  ctx = await (await fetch(`${process.env.ENGINE_URL}/api/kernel/context`, { headers: h })).json();
} catch {}
const stillFailed = (ctx?.events ?? []).filter((e) => e.type === 'kernel.drill' && e.status === 'failed').reduce((n, e) => n + e.n, 0);
results.push({ name: 'Failed engine event requeued and processed', pass: evOk && stillFailed === 0,
  evidence: `Injected event ${inj?.event_id ?? '?'}. Kernel action: ${req ? req.action : 'none recorded'}. Drill events still failed in the engine afterwards: ${ctx ? stillFailed : 'unknown'}` });

// 3. Code regression: diagnosed, patched, guard passed, tests failed before and passed after, PR or branch published.
const pr = gh(`repos/${R}/pulls?state=all&base=${encodeURIComponent(DRILL_BRANCH)}&per_page=5`)[0];
let branch = null; try { branch = gh(`repos/${R}/branches/${encodeURIComponent(`kernel/repair-${KERNEL_RUN}`)}`); } catch {}
let evidence = '';
try { execFileSync('gh', ['run', 'download', String(KERNEL_RUN), '-R', R, '-n', 'kernel-test-evidence', '-D', 'kr'], { stdio: 'ignore' }); evidence = readFileSync('kr/test-evidence.md', 'utf8'); } catch {}
const before = /Before the patch: \*\*(\w+)\*\*/.exec(evidence)?.[1], after = /After the patch: \*\*(\w+)\*\*/.exec(evidence)?.[1];
const patchReq = (report?.patch_requests ?? [])[0];
results.push({ name: 'Code regression diagnosed, patched, tested in isolation and proposed', pass: !!((pr || branch) && before === 'failure' && after === 'success' && job('publish')?.conclusion === 'success'),
  evidence: `Patch request: ${patchReq ? `${patchReq.ok ? 'written' : 'refused'} (${patchReq.summary ?? patchReq.reason ?? ''}), files ${JSON.stringify(patchReq.files ?? patchReq.refused ?? [])}` : 'none'}. Tests before: ${before ?? '?'}, after: ${after ?? '?'}. Jobs: ${jobs.map((j) => `${j.name} ${j.conclusion}`).join(', ')}. ${pr ? `Pull request: ${pr.html_url}` : branch ? `Branch pushed: kernel/repair-${KERNEL_RUN} (pull request not opened: enable "Allow GitHub Actions to create and approve pull requests")` : 'Nothing published.'}` });

const passed = results.filter((r) => r.pass).length;
console.log(`# ${passed === results.length ? 'PASSED' : 'FAILED'} ${passed}/${results.length}\n`);
console.log(`Injected at ${INJECTED_AT}. The drill only injected the failures and graded the records afterwards; the [kernel run](${kernelRun?.html_url ?? ''}) did the work, started by the same schedule-independent workflow a cron run uses. Nobody was involved.\n`);
for (const r of results) console.log(`- **${ok(r.pass)}** ${r.name}. ${r.evidence}`);
console.log(`\nBudget at the time: ${report?.budget ? `${report.budget.minutes_used_estimate}/${report.budget.limit} Actions minutes this month (estimate), level ${report.budget.level}` : 'unknown'}.`);
console.log(`\nDrill run: ${process.env.RUN_URL}`);
if (evidence) console.log(`\n${evidence}`);
