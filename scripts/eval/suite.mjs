// Scored evaluation suite: can the Evolution Kernel fix bugs it has never seen?
// Every run generates FRESH tasks: a secret seed (HMAC of the admin token and the run id, never stored in the repo)
// picks a source file and one small mutation (a flipped comparison, a swapped boolean operator, an off-by-one...).
// A mutation becomes a task only if the existing tests catch it. The kernel's real patch writer then gets exactly what
// it gets for a real regression, minus the diff: the failing test output and the contents of two candidate files (the
// faulty one and a decoy), and must return a fix. A task scores 1 only if the patched tree type-checks, passes every
// test and the patch passes the guard; anything else scores 0. No model grades anything (scripts/eval/lib.mjs).
// Controls, every run: the clean tree passes; the tree is restored afterwards; EVAL_ORACLE=1 (harness self-test,
// never recorded) hands back the original file, which must fix every task.
// Env: ENGINE_URL, ENGINE_TOKEN (verifier), CF_ACCESS_*, EVAL_SEED (secret), RUN_URL, SHA, TASKS (default 6).
// Protected path (src/kernel/constitution.ts): the kernel cannot see the seed or change how it is scored.
import { writeFileSync } from 'node:fs';
import { generateTasks, prompt, scoreTask, runTests, failures, wilson, isResource, POOL } from './lib.mjs';

const N = Math.max(1, Math.min(12, Number(process.env.TASKS ?? 6)));
const SEED = process.env.EVAL_SEED ?? '';
if (SEED.length < 16) { console.error('EVAL_SEED missing: the task seed must be secret'); process.exit(2); }
const ORACLE = process.env.EVAL_ORACLE === '1';
const access = process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {};
const H = { authorization: `Bearer ${process.env.ENGINE_TOKEN}`, 'content-type': 'application/json', ...access };
async function engine(path, body) {
  for (let i = 0; ; i++) {
    const r = await fetch(`${process.env.ENGINE_URL}${path}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    if (r.ok) return r.json();
    const t = (await r.text()).slice(0, 300);
    if (r.status < 500 || i >= 3) return { ok: false, reason: `HTTP ${r.status} ${t}`, http: r.status };
    await new Promise((res) => setTimeout(res, 15_000 * (i + 1)));
  }
}

const clean = runTests();
if (!clean.pass) { console.error('harness: the clean tree does not pass the tests; no tasks can be scored'); console.error(failures(clean.out)); process.exit(3); }
const { tasks, tried } = generateTasks(SEED, N);
console.log(`${tasks.length} task(s) generated from ${tried} candidate mutation(s) across ${POOL.length} files`);

const results = [];
for (const t of tasks) {
  const t0 = Date.now();
  const p = ORACLE ? { ok: true, files: [{ path: t.file, content: t.orig }] } : await engine('/api/eval/patch', prompt(t));
  const secs = Math.round((Date.now() - t0) / 1000);
  const s = scoreTask(t, p);
  results.push({ id: t.id, file: t.file, decoy: t.decoy, op: t.op, score: s.score, why: s.why, resource: !p.ok && isResource(p.reason), seconds: secs, summary: String(p.summary ?? '').slice(0, 200) });
  console.log(`${s.score ? 'FIXED ' : 'MISSED'} ${t.id} ${t.file} [${t.op}] ${s.why} (${secs} s)`);
}

const after = runTests();
const scored = results.filter((r) => !r.resource);
const fixed = scored.filter((r) => r.score).length;
const report = { at: new Date().toISOString(), sha: process.env.SHA, url: process.env.RUN_URL, suite: 'unseen-bug-repair-v1', tasks: results.length, scored: scored.length, fixed, score: scored.length ? +(fixed / scored.length).toFixed(3) : null, ci95: wilson(fixed, scored.length), skipped_resource: results.length - scored.length, controls: { clean_tree_passes: clean.pass, tree_restored: after.pass }, results, invalid: !after.pass };
writeFileSync('eval-report.json', JSON.stringify(report, null, 1));
console.log(`SCORE ${fixed}/${scored.length}${report.skipped_resource ? ` (${report.skipped_resource} skipped: free model limits)` : ''}, 95% CI ${report.ci95.join('-')}`);
if (!after.pass) console.error('harness: the tree did not restore cleanly; this run is not valid');
if (ORACLE) { console.log(`oracle self-test: ${fixed}/${scored.length} (must be all)`); process.exit(fixed === scored.length && after.pass ? 0 : 1); }
console.log('recorded:', JSON.stringify(await engine('/api/eval/results', report)));
