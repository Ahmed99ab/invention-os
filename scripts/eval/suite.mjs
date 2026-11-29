// Scored evaluation suite: can the Evolution Kernel fix bugs it has never seen?
// Every run generates FRESH tasks: a secret seed (HMAC of the admin token and the run id, never stored in the repo)
// picks a source file and one small mutation (a flipped comparison, a swapped boolean operator, an off-by-one...).
// A mutation becomes a task only if the existing tests catch it. The kernel's real patch writer then gets exactly what
// it gets for a real regression, minus the diff: the failing test output and the contents of two candidate files (the
// faulty one and a decoy), and must return a fix. A task scores 1 only if the patched tree type-checks, passes every
// test and the patch passes the guard; anything else scores 0. No model grades anything.
// Controls, every run: the clean tree passes (positive control: restoring the original always fixes the task, by
// construction), and each task's unfixed tree fails (negative control: a no-op patch scores 0).
// Env: R, ENGINE_URL, ENGINE_TOKEN (verifier), CF_ACCESS_*, EVAL_SEED (secret), RUN_URL, SHA, TASKS (default 6).
// This file is protected (src/kernel/constitution.ts): the kernel cannot see the seed or change how it is scored.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import ts from 'typescript';

const N = Math.max(1, Math.min(12, Number(process.env.TASKS ?? 6)));
const SEED = process.env.EVAL_SEED ?? '';
if (SEED.length < 16) { console.error('EVAL_SEED missing: the task seed must be secret'); process.exit(2); }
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

// ---------------------------------------------------------------- deterministic secret randomness
let ctr = 0;
const rnd = () => parseInt(createHash('sha256').update(`${SEED}:${ctr++}`).digest('hex').slice(0, 12), 16) / 2 ** 48;
const pick = (a) => a[Math.floor(rnd() * a.length)];

// ---------------------------------------------------------------- candidate files and mutation operators
const { isProtected } = await import(`${process.cwd()}/dist/src/kernel/constitution.js`);
const walk = (d) => readdirSync(d).flatMap((f) => { const p = `${d}/${f}`; return statSync(p).isDirectory() ? walk(p) : [p]; });
const POOL = walk('src').filter((p) => p.endsWith('.ts') && !p.endsWith('.d.ts') && !isProtected(p) && !/worker\/dashboard\.ts$|\/types\.ts$/.test(p) && statSync(p).size <= 30_000);   // whole file fits the patch writer's request
const OPS = [
  [/ === /g, ' !== '], [/ !== /g, ' === '], [/ < /g, ' <= '], [/ <= /g, ' < '], [/ > /g, ' >= '], [/ >= /g, ' > '],
  [/ && /g, ' || '], [/ \|\| /g, ' && '], [/ \+ 1\b/g, ' - 1'], [/ - 1\b/g, ' + 1'], [/Math\.max\(/g, 'Math.min('], [/Math\.min\(/g, 'Math.max('],
  [/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true'], [/\.slice\(1\)/g, '.slice(0)'], [/\.some\(/g, '.every('], [/\.every\(/g, '.some('],
];
function sites(src) {
  const out = [];
  const lines = src.split('\n'); let off = 0;
  for (const line of lines) {
    const code = line.trimStart();
    if (!(code.startsWith('//') || code.startsWith('*') || code.startsWith('/*') || code.startsWith('import ') || code.startsWith('export type') || code.startsWith('type '))) {
      for (const [re, rep] of OPS) for (const m of line.matchAll(re)) {
        const before = line.slice(0, m.index);
        if ((before.split("'").length - 1) % 2 || (before.split('"').length - 1) % 2 || (before.split('`').length - 1) % 2 || before.includes('//')) continue;
        out.push({ at: off + m.index, len: m[0].length, rep, from: m[0], line: line.trim().slice(0, 160) });
      }
    }
    off += line.length + 1;
  }
  return out;
}

// ---------------------------------------------------------------- build and test (fast path: transpile changed files only)
const TSC = JSON.parse(readFileSync('tsconfig.json', 'utf8')).compilerOptions;
const jsOf = (p) => `dist/${p.replace(/\.ts$/, '.js')}`;
const emit = (p, src) => writeFileSync(jsOf(p), ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, esModuleInterop: TSC.esModuleInterop } }).outputText);
const TESTS = readdirSync('dist/test').filter((f) => f.endsWith('.test.js') && !/routing\.test/.test(f)).map((f) => `dist/test/${f}`);
const runTests = () => { const r = spawnSync('node', ['--no-warnings', '--test', ...TESTS], { encoding: 'utf8', timeout: 180_000 }); return { pass: r.status === 0, out: `${r.stdout}\n${r.stderr}` }; };
const typecheck = () => spawnSync('npx', ['tsc', '--noEmit', '-p', '.'], { encoding: 'utf8', timeout: 180_000 });
const failures = (out) => out.split('\n').filter((l) => /^not ok|error:|expected|actual|AssertionError|at .*dist\/(src|test)/.test(l)).slice(0, 60).join('\n').slice(0, 5000);

const clean = runTests();
if (!clean.pass) { console.error('harness: the clean tree does not pass the tests; no tasks can be scored'); console.error(failures(clean.out)); process.exit(3); }

// ---------------------------------------------------------------- generate tasks
const tasks = []; let tried = 0;
while (tasks.length < N && tried < N * 12) {
  tried++;
  const file = pick(POOL); const orig = readFileSync(file, 'utf8'); const ss = sites(orig);
  if (!ss.length) continue;
  const s = pick(ss);
  const mutated = orig.slice(0, s.at) + s.from.replace(new RegExp(s.from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), s.rep) + orig.slice(s.at + s.len);
  if (mutated === orig || tasks.some((t) => t.file === file && t.at === s.at)) continue;
  emit(file, mutated); const r = runTests(); emit(file, orig);
  if (r.pass) continue;   // a mutation the tests do not catch is not a fair task
  const decoy = pick(POOL.filter((p) => p !== file));
  tasks.push({ id: createHash('sha256').update(`${SEED}:${file}:${s.at}`).digest('hex').slice(0, 10), file, at: s.at, mutated, orig, decoy, failing: failures(r.out), op: `${s.from.trim()} -> ${s.rep.trim()}` });
}
console.log(`${tasks.length} task(s) generated from ${tried} candidate mutation(s) across ${POOL.length} files`);

// ---------------------------------------------------------------- let the kernel fix each one, score it
const tree = POOL;
const results = [];
for (const t of tasks) {
  const files = [t.file, t.decoy].sort().map((p) => ({ path: p, content: p === t.file ? t.mutated : readFileSync(p, 'utf8') }));
  const t0 = Date.now();
  // EVAL_ORACLE=1 (harness self-test only, never recorded): the 'patch' is the original file, which must score 1.
  const p = process.env.EVAL_ORACLE === '1' ? { ok: true, files: [{ path: t.file, content: t.orig }] } : await engine('/api/eval/patch', { goal: 'Make the failing tests pass by fixing the cause in the source code. Do not edit or weaken tests.', diagnosis: '', evidence: `FAILING TEST OUTPUT:\n${t.failing}`, files, tree });
  const secs = Math.round((Date.now() - t0) / 1000);
  let score = 0, why = '';
  if (!p.ok) why = `no patch: ${String(p.reason ?? '').slice(0, 200)}`;
  else {
    const touched = (p.files ?? []).map((f) => f.path);
    const saved = new Map(touched.map((f) => { try { return [f, readFileSync(f, 'utf8')]; } catch { return [f, null]; } }));
    writeFileSync(t.file, t.mutated);
    for (const f of p.files) writeFileSync(f.path, f.content);
    for (const f of new Set([t.file, ...touched])) if (f.endsWith('.ts') && f.startsWith('src/')) emit(f, readFileSync(f, 'utf8'));
    const tc = typecheck(); const r = tc.status === 0 ? runTests() : { pass: false, out: '' };
    score = tc.status === 0 && r.pass ? 1 : 0;
    why = score ? `fixed (${touched.join(', ')})` : tc.status !== 0 ? `patch does not type-check: ${(tc.stdout ?? '').split('\n')[0]?.slice(0, 160)}` : `tests still fail after the patch: ${failures(r.out).split('\n')[0]?.slice(0, 160)}`;
    // restore the clean tree
    writeFileSync(t.file, t.orig); emit(t.file, t.orig);
    for (const [f, c] of saved) if (f !== t.file) { if (c === null) { try { execFileSync('rm', ['-f', f]); } catch {} } else { writeFileSync(f, c); if (f.endsWith('.ts') && f.startsWith('src/')) emit(f, c); } }
  }
  const resource = !p.ok && /limit|quota|429|rate|ResourcesExhausted|cooldown/i.test(String(p.reason ?? ''));
  results.push({ id: t.id, file: t.file, decoy: t.decoy, op: t.op, score, why, resource, seconds: secs, summary: String(p.summary ?? '').slice(0, 200) });
  console.log(`${score ? 'FIXED ' : 'MISSED'} ${t.id} ${t.file} [${t.op}] ${why} (${secs} s)`);
}

const after = runTests();
const scored = results.filter((r) => !r.resource);
const fixed = scored.filter((r) => r.score).length;
const wilson = (k, n, z = 1.96) => { if (!n) return [0, 0]; const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [+((c - m) / d).toFixed(3), +((c + m) / d).toFixed(3)]; };
const report = { at: new Date().toISOString(), sha: process.env.SHA, url: process.env.RUN_URL, suite: 'unseen-bug-repair-v1', tasks: results.length, scored: scored.length, fixed, score: scored.length ? +(fixed / scored.length).toFixed(3) : null, ci95: wilson(fixed, scored.length), skipped_resource: results.length - scored.length, controls: { clean_tree_passes: clean.pass, tree_restored: after.pass, unfixed_tasks_fail: tasks.length }, results };
writeFileSync('eval-report.json', JSON.stringify(report, null, 1));
console.log(`SCORE ${fixed}/${scored.length}${report.skipped_resource ? ` (${report.skipped_resource} skipped: free model limits)` : ''}, 95% CI ${report.ci95.join('-')}`);
if (!after.pass) { console.error('harness: the tree did not restore cleanly; this run is not valid'); report.invalid = true; writeFileSync('eval-report.json', JSON.stringify(report, null, 1)); }
if (process.env.EVAL_ORACLE === '1') { console.log(`oracle self-test: ${fixed}/${scored.length} (must be all)`); process.exit(fixed === scored.length && after.pass ? 0 : 1); }
console.log('recorded:', JSON.stringify(await engine('/api/eval/results', report)));
