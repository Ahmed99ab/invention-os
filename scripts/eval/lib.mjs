// Shared by the scored evaluation suite (suite.mjs) and the measured-gain gate (gate.mjs): hidden task generation from
// a secret seed, and trusted scoring (type-check + tests + guard; no model). Runs in the main checkout (cwd), built.
// Protected path (src/kernel/constitution.ts).
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import ts from 'typescript';

const { isProtected, checkPatch } = await import(`${process.cwd()}/dist/src/kernel/constitution.js`);
const walk = (d) => readdirSync(d).flatMap((f) => { const p = `${d}/${f}`; return statSync(p).isDirectory() ? walk(p) : [p]; });
// Every non-protected source file small enough to be given whole to the patch writer.
export const POOL = walk('src').filter((p) => p.endsWith('.ts') && !p.endsWith('.d.ts') && !isProtected(p) && !/worker\/dashboard\.ts$|\/types\.ts$/.test(p) && statSync(p).size <= 30_000);
const OPS = [
  [/ === /g, ' !== '], [/ !== /g, ' === '], [/ < /g, ' <= '], [/ <= /g, ' < '], [/ > /g, ' >= '], [/ >= /g, ' > '],
  [/ && /g, ' || '], [/ \|\| /g, ' && '], [/ \+ 1\b/g, ' - 1'], [/ - 1\b/g, ' + 1'], [/Math\.max\(/g, 'Math.min('], [/Math\.min\(/g, 'Math.max('],
  [/\btrue\b/g, 'false'], [/\bfalse\b/g, 'true'], [/\.slice\(1\)/g, '.slice(0)'], [/\.some\(/g, '.every('], [/\.every\(/g, '.some('],
];
function sites(src) {
  const out = []; let off = 0;
  for (const line of src.split('\n')) {
    const code = line.trimStart();
    if (!(code.startsWith('//') || code.startsWith('*') || code.startsWith('/*') || code.startsWith('import ') || code.startsWith('export type') || code.startsWith('type '))) {
      for (const [re, rep] of OPS) for (const m of line.matchAll(re)) {
        const before = line.slice(0, m.index);
        if ((before.split("'").length - 1) % 2 || (before.split('"').length - 1) % 2 || (before.split('`').length - 1) % 2 || before.includes('//')) continue;
        out.push({ at: off + m.index, len: m[0].length, rep, from: m[0] });
      }
    }
    off += line.length + 1;
  }
  return out;
}

const TSC = JSON.parse(readFileSync('tsconfig.json', 'utf8')).compilerOptions;
const jsOf = (p) => `dist/${p.replace(/\.ts$/, '.js')}`;
export const emit = (p, src) => writeFileSync(jsOf(p), ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022, esModuleInterop: TSC.esModuleInterop } }).outputText);
// The slow routing tests (real one-minute waits) are left out; every other test runs for each task.
const TESTS = readdirSync('dist/test').filter((f) => f.endsWith('.test.js') && !/routing\.test/.test(f)).map((f) => `dist/test/${f}`);
export const runTests = () => { const r = spawnSync('node', ['--no-warnings', '--test', ...TESTS], { encoding: 'utf8', timeout: 180_000 }); return { pass: r.status === 0, out: `${r.stdout}\n${r.stderr}` }; };
const typecheck = () => spawnSync('npx', ['tsc', '--noEmit', '-p', '.'], { encoding: 'utf8', timeout: 180_000 });
export const failures = (out) => out.split('\n').filter((l) => /^not ok|error:|expected|actual|AssertionError|at .*dist\/(src|test)/.test(l)).slice(0, 60).join('\n').slice(0, 5000);

/** Fresh tasks from a secret seed: one mutation each, kept only if the existing tests catch it. */
export function generateTasks(seed, n) {
  let ctr = 0;
  const rnd = () => parseInt(createHash('sha256').update(`${seed}:${ctr++}`).digest('hex').slice(0, 12), 16) / 2 ** 48;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const tasks = []; let tried = 0;
  while (tasks.length < n && tried < n * 12) {
    tried++;
    const file = pick(POOL); const orig = readFileSync(file, 'utf8'); const ss = sites(orig);
    if (!ss.length) continue;
    const s = pick(ss);
    const mutated = orig.slice(0, s.at) + s.rep + orig.slice(s.at + s.len);
    if (mutated === orig || tasks.some((t) => t.file === file && t.at === s.at)) continue;
    emit(file, mutated); const r = runTests(); emit(file, orig);
    if (r.pass) continue;   // a mutation the tests do not catch is not a fair task
    const decoy = pick(POOL.filter((p) => p !== file));
    tasks.push({ id: createHash('sha256').update(`${seed}:${file}:${s.at}`).digest('hex').slice(0, 10), file, at: s.at, mutated, orig, decoy, failing: failures(r.out), op: `${s.from.trim()} -> ${s.rep.trim()}` });
  }
  return { tasks, tried };
}

/** What the patch writer is given for a task: never the original file. */
export const prompt = (t) => ({
  goal: 'Make the failing tests pass by fixing the cause in the source code. Do not edit or weaken tests.', diagnosis: '',
  evidence: `FAILING TEST OUTPUT:\n${t.failing}`, tree: POOL,
  files: [t.file, t.decoy].sort().map((p) => ({ path: p, content: p === t.file ? t.mutated : readFileSync(p, 'utf8') })),
});

/** Trusted scoring of one patch on one task: 1 only if the guard accepts it, the tree type-checks and every test passes. */
export function scoreTask(t, patch) {
  if (!patch?.ok) return { score: 0, why: `no patch: ${String(patch?.reason ?? '').slice(0, 200)}` };
  const files = (patch.files ?? []).map((f) => ({ path: String(f.path ?? '').replace(/^\.?\//, ''), content: String(f.content ?? '') }));
  const problems = checkPatch({ kind: 'repair', files });
  if (problems.length) return { score: 0, why: `refused by the guard: ${problems.join('; ').slice(0, 200)}` };
  const touched = files.map((f) => f.path);
  const saved = new Map(touched.map((f) => { try { return [f, readFileSync(f, 'utf8')]; } catch { return [f, null]; } }));
  let res;
  try {
    writeFileSync(t.file, t.mutated);
    for (const f of files) writeFileSync(f.path, f.content);
    for (const f of new Set([t.file, ...touched])) if (f.endsWith('.ts') && f.startsWith('src/')) emit(f, readFileSync(f, 'utf8'));
    const tc = typecheck(); const r = tc.status === 0 ? runTests() : { pass: false, out: '' };
    res = tc.status === 0 && r.pass ? { score: 1, why: `fixed (${touched.join(', ')})` }
      : { score: 0, why: tc.status !== 0 ? `patch does not type-check: ${(tc.stdout ?? '').split('\n')[0]?.slice(0, 160)}` : `tests still fail after the patch: ${failures(r.out).split('\n')[0]?.slice(0, 160)}` };
  } finally {
    writeFileSync(t.file, t.orig); emit(t.file, t.orig);
    for (const [f, c] of saved) if (f !== t.file) { if (c === null) { try { execFileSync('rm', ['-f', f]); } catch {} } else { writeFileSync(f, c); if (f.endsWith('.ts') && f.startsWith('src/')) emit(f, c); } }
  }
  return res;
}

export const wilson = (k, n, z = 1.96) => { if (!n) return [0, 0]; const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [+((c - m) / d).toFixed(3), +((c + m) / d).toFixed(3)]; };
// Only genuine free-tier exhaustion is excluded. (The first gate run excluded 4 tasks because /rate/ matched the file
// name strategy.ts in an ordinary "edit does not match" failure; those were reasoning failures and must count.)
export const isResource = (reason) => /model-call limit|call cap \d|quota|\b429\b|rate.?limit|too many requests|ResourcesExhausted|cooldown/i.test(String(reason ?? ''));
