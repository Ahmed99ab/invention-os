// Measured-gain gate: does a candidate change to the kernel's patch writer measurably beat the current one?
// Both arms (main and the candidate) get the SAME fresh hidden tasks (secret seed, two rounds), each arm's own compiled
// code runs in the sandbox (no network, no secrets, cannot read the source tree), every patch is scored here by the
// trusted scorer (type-check + tests + guard; no model). The decision rule is fixed in advance (RULE below and the
// improve.measured_gain criterion) and is computed, not judged. A pass only marks the change as eligible: the owner
// still decides whether to merge it. Protected path (src/kernel/constitution.ts).
// Env: CAND (candidate checkout, built), EVAL_SEED (secret), ENGINE_URL, ENGINE_TOKEN (verifier), CF_ACCESS_*,
//      RUN_URL, SHA, CAND_REF, CAND_SHA, TASKS (per round, default 8), ROUNDS (default 2), DRY_MODEL=1 (offline test).
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, cpSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { generateTasks, prompt, scoreTask, runTests, failures, isResource, wilson } from './lib.mjs';

export const RULE = { min_pairs: 12, min_net_gain: 3, max_p: 0.05, no_round_worse: true };
const N = Math.max(4, Math.min(12, Number(process.env.TASKS ?? 8))), ROUNDS = Math.max(1, Math.min(3, Number(process.env.ROUNDS ?? 2)));
const SEED = process.env.EVAL_SEED ?? '';
if (SEED.length < 16) { console.error('EVAL_SEED missing: the task seed must be secret'); process.exit(2); }
const CAND = process.env.CAND;
if (!CAND || !existsSync(`${CAND}/dist/src/kernel/kernel.js`)) { console.error('CAND must be a built checkout of the candidate'); process.exit(2); }
const access = process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {};
const H = { authorization: `Bearer ${process.env.ENGINE_TOKEN}`, 'content-type': 'application/json', ...access };
async function engine(path, body) {
  for (let i = 0; ; i++) {
    const r = await fetch(`${process.env.ENGINE_URL}${path}`, { method: 'POST', headers: H, body: JSON.stringify(body) });
    if (r.ok) return r.json();
    const t = (await r.text()).slice(0, 300);
    if (r.status < 500 || i >= 3) return { ok: false, reason: `HTTP ${r.status} ${t}` };
    await new Promise((res) => setTimeout(res, 15_000 * (i + 1)));
  }
}

// ---------------------------------------------------------------- 1. the candidate must be a fair, reviewable change
// A candidate could "win" by reading the answers instead of fixing bugs. It may only change non-protected source,
// must stay small, and may not add file, process, network, environment or dynamic-import access. Anything else is
// refused here and left to the owner.
const diff = execFileSync('git', ['-C', CAND, 'diff', '--unified=0', `${process.env.BASE_SHA ?? 'origin/main'}...HEAD`], { encoding: 'utf8', maxBuffer: 64e6 });
const changed = execFileSync('git', ['-C', CAND, 'diff', '--name-only', `${process.env.BASE_SHA ?? 'origin/main'}...HEAD`], { encoding: 'utf8' }).split('\n').filter(Boolean);
const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
const { isProtected } = await import(`${process.cwd()}/dist/src/kernel/constitution.js`);
const guard = [];
for (const f of changed) if (isProtected(f) || !/^(src|test)\//.test(f)) guard.push(`changes ${f} (only non-protected src/ and test/ may change)`);
if (added.join('\n').length > 12_000) guard.push(`adds ${added.join('\n').length} characters (at most 12000)`);
for (const l of added) if (/node:(fs|child_process|net|http|https|worker_threads|vm)|\bfetch\(|process\.env|\bimport\(|readFileSync|readdirSync|\bdist\/|require\(/.test(l)) guard.push(`adds forbidden access: ${l.slice(0, 140)}`);

// ---------------------------------------------------------------- 2. model socket: the arms' only way out
const SB = process.env.GATE_DIR ?? '/srv/gate';
const calls = { main: 0, cand: 0 }; let arm = 'main'; const CAP = N * 4;
const sock = `${SB}/model.sock`;
const server = createServer((req, res) => {
  let d = ''; req.on('data', (c) => (d += c)); req.on('end', async () => {
    let out;
    if (++calls[arm] > CAP) out = { ok: false, reason: `arm call cap ${CAP} reached` };
    else if (process.env.DRY_MODEL === '1') out = { ok: true, text: '{"summary":"dry","files":[]}' };
    else { const b = JSON.parse(d || '{}'); out = await engine('/api/eval/complete', { system: b.system, user: b.user, maxTokens: b.maxTokens }); }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(out));
  });
});

async function runArm(name, dist, tasksFile) {
  const dir = `${SB}/${name}`; rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  cpSync(`${dist}/dist`, `${dir}/dist`, { recursive: true }); cpSync(`${dist}/schema.sql`, `${dir}/dist/schema.sql`);
  cpSync(new URL('./arm.mjs', import.meta.url).pathname, `${dir}/arm.mjs`);
  execFileSync('chmod', ['-R', 'a+rX', dir]); chmodSync(dir, 0o777);
  const out = `${dir}/out.json`;
  const node = process.execPath;
  const cmd = process.env.NO_SANDBOX === '1' ? [node, [`${dir}/arm.mjs`, `${dir}/dist`, tasksFile, sock, out]]
    : ['sudo', ['unshare', '--net', '--', 'sudo', '-u', 'sbx', 'env', '-i', 'PATH=/usr/bin:/bin', 'HOME=/tmp', node, '--no-warnings', `${dir}/arm.mjs`, `${dir}/dist`, tasksFile, sock, out]];
  arm = name;
  // Asynchronous: this process must keep answering the arm's model calls on the socket while the arm runs.
  const r = await new Promise((resolve) => {
    const ch = spawn(cmd[0], cmd[1]); let so = '', se = '';
    const kill = setTimeout(() => ch.kill('SIGKILL'), 40 * 60_000);
    ch.stdout.on('data', (d) => (so += d)); ch.stderr.on('data', (d) => (se += d));
    ch.on('close', (status) => { clearTimeout(kill); resolve({ status, stdout: so, stderr: se }); });
  });
  console.log(`[${name}] ${(r.stdout ?? '').trim().split('\n').slice(-N - 2).join(`\n[${name}] `)}`);
  if (r.status !== 0) console.log(`[${name}] exited ${r.status}: ${(r.stderr ?? '').slice(-600)}`);
  try { return JSON.parse(readFileSync(out, 'utf8')); } catch { return []; }
}

// One-sided exact sign test on discordant pairs: P(X >= b) for X ~ Bin(b + c, 1/2).
const signP = (b, c) => { const n = b + c; if (!n) return 1; let p = 0; const C = (n, k) => { let r = 1; for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i; return r; }; for (let k = b; k <= n; k++) p += C(n, k); return +(p / 2 ** n).toFixed(4); };

const report = { at: new Date().toISOString(), sha: process.env.SHA, url: process.env.RUN_URL, candidate: { ref: process.env.CAND_REF ?? null, sha: process.env.CAND_SHA ?? null, files: changed }, rule: RULE, guard, rounds: [] };
if (!guard.length) {
  const clean = runTests();
  if (!clean.pass) { console.error('harness: clean main tree fails its tests'); console.error(failures(clean.out)); process.exit(3); }
  mkdirSync(SB, { recursive: true }); chmodSync(SB, 0o777); rmSync(sock, { force: true });
  await new Promise((r) => server.listen(sock, r)); chmodSync(sock, 0o666);
  for (let r = 0; r < ROUNDS; r++) {
    const seed = createHash('sha256').update(`${SEED}:round:${r}`).digest('hex');
    const { tasks } = generateTasks(seed, N);
    const tf = `${SB}/tasks-${r}.json`; writeFileSync(tf, JSON.stringify(tasks.map((t) => ({ id: t.id, prompt: prompt(t) })))); chmodSync(tf, 0o644);
    // Alternate which arm goes first, so neither always gets the fresher free-model allowance.
    const order = r % 2 ? ['cand', 'main'] : ['main', 'cand'];
    const outs = {};
    for (const a of order) outs[a] = await runArm(a, a === 'main' ? process.cwd() : CAND, tf);
    const pairs = tasks.map((t) => {
      const pm = outs.main.find((x) => x.id === t.id)?.patch, pc = outs.cand.find((x) => x.id === t.id)?.patch;
      const resource = (!pm?.ok && isResource(pm?.reason)) || (!pc?.ok && isResource(pc?.reason));
      const sm = scoreTask(t, pm), sc = scoreTask(t, pc);
      console.log(`round ${r + 1} ${t.id} ${t.file} [${t.op}]: main ${sm.score} (${sm.why.slice(0, 80)}), candidate ${sc.score} (${sc.why.slice(0, 80)})${resource ? ' [excluded: free-model limit]' : ''}`);
      return { id: t.id, file: t.file, op: t.op, main: sm.score, cand: sc.score, main_why: sm.why, cand_why: sc.why, resource };
    });
    const v = pairs.filter((p) => !p.resource);
    report.rounds.push({ round: r + 1, tasks: tasks.length, valid: v.length, main_fixed: v.filter((p) => p.main).length, cand_fixed: v.filter((p) => p.cand).length, b: v.filter((p) => p.cand && !p.main).length, c: v.filter((p) => p.main && !p.cand).length, pairs });
  }
  server.close();
  report.tree_restored = runTests().pass;
}
const v = report.rounds.reduce((s, r) => s + r.valid, 0), b = report.rounds.reduce((s, r) => s + r.b, 0), c = report.rounds.reduce((s, r) => s + r.c, 0);
const mf = report.rounds.reduce((s, r) => s + r.main_fixed, 0), cf = report.rounds.reduce((s, r) => s + r.cand_fixed, 0);
report.summary = { valid_pairs: v, main_fixed: mf, cand_fixed: cf, main_rate: v ? +(mf / v).toFixed(3) : null, cand_rate: v ? +(cf / v).toFixed(3) : null, main_ci95: wilson(mf, v), cand_ci95: wilson(cf, v), b, c, net_gain: b - c, p_value: signP(b, c), calls };
report.verdict = guard.length ? 'REFUSED' : report.tree_restored === false ? 'INVALID'
  : v < RULE.min_pairs ? 'INCONCLUSIVE'
  : (b - c >= RULE.min_net_gain && report.summary.p_value <= RULE.max_p && report.rounds.every((r) => r.b >= r.c)) ? 'GAIN' : 'NO_GAIN';
report.reason = { REFUSED: `the candidate is not a fair change: ${guard.join('; ')}`, INVALID: 'the tree did not restore cleanly', INCONCLUSIVE: `only ${v} valid paired tasks (${RULE.min_pairs} needed): too few tasks, or tasks excluded for free-model limits; run again (after the daily reset if limits were hit)`,
  GAIN: `candidate fixed ${b - c} more tasks than main on the same hidden tasks (p = ${report.summary.p_value}); eligible for the owner's review`, NO_GAIN: `net gain ${b - c} (needs ${RULE.min_net_gain}), p = ${report.summary.p_value} (needs ${RULE.max_p} or less), every round no worse: ${report.rounds.every((r) => r.b >= r.c)}` }[report.verdict];
writeFileSync('gate-report.json', JSON.stringify(report, null, 1));
writeFileSync('gate-report.md', [`## Measured-gain gate: ${report.verdict}`, '', report.reason, '',
  `Main fixed ${mf}/${v} (95% CI ${report.summary.main_ci95.join('-')}), candidate ${cf}/${v} (${report.summary.cand_ci95.join('-')}); only the candidate: ${b}, only main: ${c}.`,
  `Rule, fixed in advance: at least ${RULE.min_pairs} valid paired tasks, net gain at least ${RULE.min_net_gain}, one-sided sign test p at most ${RULE.max_p}, no round worse. Fresh hidden tasks, both arms sandboxed, scored by type-check and tests; no model grades anything.`,
  '', ...report.rounds.flatMap((r) => [`### Round ${r.round}: main ${r.main_fixed}/${r.valid}, candidate ${r.cand_fixed}/${r.valid}`, ...r.pairs.map((p) => `- ${p.file} [${p.op}]: main ${p.main ? 'fixed' : 'missed'}, candidate ${p.cand ? 'fixed' : 'missed'}${p.resource ? ' (excluded)' : ''}`)]),
  '', 'A GAIN only makes the change eligible. The owner decides whether to merge it.'].join('\n'));
console.log(`VERDICT ${report.verdict}: ${report.reason}`);
if (process.env.DRY_MODEL !== '1') console.log('recorded:', JSON.stringify(await engine('/api/eval/gate', report)));
