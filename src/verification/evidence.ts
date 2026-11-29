// Capability Verification Framework: raw evidence from the engine's own records.
// Everything here is plain SQL over stored measurements (runs, experiments, costs, claims). No model is asked and no
// agent's self-description is read: a capability is graded from what was recorded happening, never from what the
// system says about itself. The grader (scripts/verify/grade.mjs) runs outside the engine, from main.
// This file is protected (src/kernel/constitution.ts): the Evolution Kernel cannot change how it is graded.
import type { Store } from '../store/store.js';
import type { Engine } from '../engine/engine.js';
import { writePatch } from '../kernel/kernel.js';

const HISTORY_MAX = 120;

export async function verificationEvidence(store: Store) {
  const q = (sql: string, p: unknown[] = []) => store.db.all<any>(sql, p);
  const prereg = (s: string) => { try { return JSON.parse(s); } catch { return null; } };
  const compute = (await q(`SELECT e.id, e.mission_id, e.status, e.metric, e.success_threshold, e.metric_value, e.created_at, e.updated_at,
      (SELECT COUNT(*) FROM compute_runs r WHERE r.experiment_id=e.id AND r.split='dev') dev_runs,
      (SELECT COUNT(*) FROM compute_runs r WHERE r.experiment_id=e.id AND r.split='test' AND r.status='ok') test_runs,
      (SELECT MIN(created_at) FROM compute_runs r WHERE r.experiment_id=e.id AND r.split='test') test_at,
      (SELECT run_url FROM compute_runs r WHERE r.experiment_id=e.id AND r.split='test' ORDER BY created_at DESC LIMIT 1) test_url,
      (SELECT data_sha256 FROM compute_runs r WHERE r.experiment_id=e.id AND r.split='test' ORDER BY created_at DESC LIMIT 1) test_data
    FROM experiments e WHERE e.kind='compute' ORDER BY e.created_at`)).map(e => {
    const pr = prereg(e.success_threshold);
    return { id: e.id, mission_id: e.mission_id, status: e.status, benchmark: pr?.benchmark ?? null, metric: e.metric,
      registered_at: pr?.registered_at ?? null, split: pr?.split ?? null, rule: pr?.rule ?? null, value: e.metric_value,
      dev_runs: e.dev_runs, test_runs: e.test_runs, test_at: e.test_at, test_url: e.test_url, test_data_sha256: e.test_data, updated_at: e.updated_at };
  });
  return {
    generated_at: new Date().toISOString(),
    missions: await q(`SELECT id, title, status, cycle, created_at FROM missions`),
    cycles: await q(`SELECT mission_id, cycle, created_at, progress FROM history ORDER BY created_at`),
    claims: await q(`SELECT mission_id, status, COUNT(*) n, SUM(CASE WHEN quote IS NOT NULL AND quote<>'' THEN 1 ELSE 0 END) quoted,
      SUM(CASE WHEN verify_url IS NOT NULL AND verify_url<>'' THEN 1 ELSE 0 END) with_url FROM claims GROUP BY mission_id, status`),
    hypotheses: await q(`SELECT mission_id, status, COUNT(*) n FROM hypotheses GROUP BY mission_id, status`),
    compute,
    // Scientific tool registry with the measured uses the engine recorded (src/compute/tools.ts).
    tools: JSON.parse((await store.getSystem('compute:tools')) ?? '[]').map((t: any) => ({ id: t.id, status: t.status, available_in_sandbox: t.available_in_sandbox ?? null, uses: t.uses ?? [] })),
    costs: {
      total: (await q(`SELECT COUNT(*) calls, COALESCE(SUM(usd),0) usd FROM costs`))[0],
      paid_calls: (await q(`SELECT COUNT(*) n FROM costs WHERE usd > 0`))[0].n,
      by_provider: await q(`SELECT provider, COUNT(*) calls, COALESCE(SUM(usd),0) usd FROM costs GROUP BY provider`),
    },
    evolution: await q(`SELECT kind, status, change_kind, COUNT(*) n FROM evolution_items WHERE kind<>'radar' GROUP BY kind, status, change_kind`),
    method_changes: await q(`SELECT status, COUNT(*) n FROM method_changes GROUP BY status`).catch(() => []),
    incidents: await q(`SELECT category, status, COUNT(*) n FROM kernel_incidents GROUP BY category, status`).catch(() => []),
    autonomy: {
      results: JSON.parse((await store.getSystem('autonomy:results')) ?? '{}'),
      certified: JSON.parse((await store.getSystem('autonomy:certified')) ?? 'null'),
      history: JSON.parse((await store.getSystem('autonomy:history')) ?? '[]'),
    },
    heartbeat: JSON.parse((await store.getSystem('heartbeat:last')) ?? 'null'),
    ci_budget: JSON.parse((await store.getSystem('kernel:budget')) ?? 'null'),
    eval: JSON.parse((await store.getSystem('eval:history')) ?? '[]'),
    gate: JSON.parse((await store.getSystem('gate:history')) ?? '[]'),
    // Dispatches the engine itself made: used to tell the system's own runs from runs a person started.
    dispatches: await q(`SELECT actor, action, target, created_at FROM audit WHERE actor IN ('heartbeat','kernel') AND (action LIKE '%dispatched%' OR action LIKE 'workflow %') ORDER BY created_at DESC LIMIT 1000`),
  };
}

/** Stores a graded report from the verification workflow and appends a compact entry to the history. */
export async function recordVerification(store: Store, report: any) {
  if (!report || !Array.isArray(report.capabilities)) return { ok: false, reason: 'no capabilities' };
  const prev = JSON.parse((await store.getSystem('verification:history')) ?? '[]') as any[];
  const entry = { at: new Date().toISOString(), sha: String(report.sha ?? '').slice(0, 40), url: report.url ?? null,
    statuses: Object.fromEntries(report.capabilities.map((c: any) => [c.id, c.status])),
    passes: Object.fromEntries(report.capabilities.map((c: any) => [c.id, c.passed_now === true])) };
  const history = [...prev, entry].slice(-HISTORY_MAX);
  await store.setSystem('verification:latest', JSON.stringify(report).slice(0, 400_000));
  await store.setSystem('verification:history', JSON.stringify(history));
  await store.insert('audit', { id: `aud_${crypto.randomUUID()}`, actor: 'verification', action: 'capability verification recorded', target: report.sha ?? null, detail: { counts: report.counts ?? null, regressions: report.regressions ?? [] }, created_at: new Date().toISOString() });
  return { ok: true, entries: history.length };
}

export async function verificationState(store: Store) {
  return {
    latest: JSON.parse((await store.getSystem('verification:latest')) ?? 'null'),
    history: JSON.parse((await store.getSystem('verification:history')) ?? '[]'),
  };
}

// ---------------------------------------------------------------- scored evaluation suite
// The suite (scripts/eval/suite.mjs) asks the kernel's real patch writer to fix hidden, freshly generated bugs. Its
// calls are metered as eval:engineer under their own daily cap, so an evaluation never uses up the kernel's repair
// allowance, and they go through exactly the same code path as a real repair.
export const EVAL_CALLS_PER_DAY = 100;
export async function evalPatch(engine: Engine, body: any) {
  const st = engine.store;
  const day = new Date(); day.setUTCHours(0, 0, 0, 0);
  const used = Number((await st.db.all<{ n: number }>(`SELECT COUNT(*) n FROM costs WHERE role='eval:engineer' AND created_at >= ?`, [day.toISOString()]))[0]?.n ?? 0);
  if (used >= EVAL_CALLS_PER_DAY) return { ok: false, reason: `evaluation daily model-call limit reached (${EVAL_CALLS_PER_DAY})` };
  const before = Number((await st.db.all<{ r: number }>(`SELECT COALESCE(MAX(rowid),0) r FROM costs`))[0]?.r ?? 0);
  try {
    return await writePatch(engine, { kind: 'repair', goal: String(body.goal ?? ''), diagnosis: String(body.diagnosis ?? ''), evidence: String(body.evidence ?? ''), files: Array.isArray(body.files) ? body.files.slice(0, 4) : [], tree: Array.isArray(body.tree) ? body.tree.slice(0, 400) : [] });
  } catch (e) { return { ok: false, reason: (e as Error).message.slice(0, 400) }; }
  finally { await st.db.run(`UPDATE costs SET role='eval:engineer' WHERE rowid > ? AND role LIKE 'kernel:%'`, [before]); }
}

export async function recordEval(store: Store, report: any) {
  if (!report || typeof report.suite !== 'string' || !Array.isArray(report.results)) return { ok: false, reason: 'not an evaluation report' };
  const prev = JSON.parse((await store.getSystem('eval:history')) ?? '[]') as any[];
  const entry = { at: new Date().toISOString(), sha: String(report.sha ?? '').slice(0, 40), url: report.url ?? null, suite: report.suite, tasks: report.tasks, scored: report.scored, fixed: report.fixed, score: report.score, ci95: report.ci95, invalid: !!report.invalid, skipped_resource: report.skipped_resource ?? 0 };
  await store.setSystem('eval:history', JSON.stringify([...prev, entry].slice(-HISTORY_MAX)));
  await store.setSystem('eval:latest', JSON.stringify(report).slice(0, 200_000));
  return { ok: true, entries: prev.length + 1 };
}

/** Measured-gain gate: a plain model call for a CANDIDATE patch writer running in a sandbox without network or
 *  secrets. The candidate builds its own prompt and parses the reply; only the call itself happens here, on the
 *  approved free models for code, metered as eval:engineer. */
export async function evalComplete(engine: Engine, body: any) {
  const st = engine.store;
  const day = new Date(); day.setUTCHours(0, 0, 0, 0);
  const used = Number((await st.db.all<{ n: number }>(`SELECT COUNT(*) n FROM costs WHERE role='eval:engineer' AND created_at >= ?`, [day.toISOString()]))[0]?.n ?? 0);
  if (used >= EVAL_CALLS_PER_DAY) return { ok: false, reason: `evaluation daily model-call limit reached (${EVAL_CALLS_PER_DAY})` };
  const before = Number((await st.db.all<{ r: number }>(`SELECT COALESCE(MAX(rowid),0) r FROM costs`))[0]?.r ?? 0);
  try {
    const m = (await st.missions()).find(x => x.status === 'active') ?? (await st.missions())[0];
    const r = await engine.sup.call('engineer', m, { system: String(body.system ?? '').slice(0, 20_000), user: String(body.user ?? '').slice(0, 120_000), maxTokens: Math.min(8000, Number(body.maxTokens) || 6000) }, { critical: true, kernel: true, dataClass: 'code' });
    return { ok: true, text: r.text };
  } catch (e) { return { ok: false, reason: (e as Error).message.slice(0, 400) }; }
  finally { await st.db.run(`UPDATE costs SET role='eval:engineer', mission_id=NULL, cycle=NULL WHERE rowid > ? AND role IN ('engineer', 'kernel:engineer')`, [before]); }
}

/** Stores a measured-gain gate verdict (scripts/eval/gate.mjs). */
export async function recordGate(store: Store, report: any) {
  if (!report || typeof report.verdict !== 'string' || !report.summary) return { ok: false, reason: 'not a gate report' };
  const prev = JSON.parse((await store.getSystem('gate:history')) ?? '[]') as any[];
  const entry = { at: new Date().toISOString(), url: report.url ?? null, verdict: report.verdict, reason: String(report.reason ?? '').slice(0, 400), candidate: report.candidate ?? null, summary: report.summary };
  await store.setSystem('gate:history', JSON.stringify([...prev, entry].slice(-HISTORY_MAX)));
  return { ok: true, entries: prev.length + 1 };
}

/** For the kernel's self-improvement trial: HOW its patch writer failed on the latest hidden evaluation, by category,
 *  without the tasks (file names and mutations are left out; the tasks are never reused anyway). */
export async function evalProfile(store: Store) {
  const latest = JSON.parse((await store.getSystem('eval:latest')) ?? 'null');
  const hist = JSON.parse((await store.getSystem('eval:history')) ?? '[]') as any[];
  if (!latest) return { scored: 0 };
  const cat = (why: string) => /does not match exactly once/.test(why) ? 'an edit\'s "old" text did not match the file exactly once'
    : /a file whose contents were not given/.test(why) ? 'edited a file whose contents were not given'
    : /no files in the patch/.test(why) ? 'returned no files' : /does not type-check/.test(why) ? 'the patch did not type-check'
    : /tests still fail/.test(why) ? 'the patch applied but the tests still failed (wrong fix or wrong file)' : /refused by the guard/.test(why) ? 'refused by the guard'
    : /JSON/i.test(why) ? 'the reply was not valid JSON' : 'other';
  const misses = (latest.results ?? []).filter((r: any) => !r.score && !r.resource);
  const failures: Record<string, number> = {};
  for (const r of misses) failures[cat(String(r.why))] = (failures[cat(String(r.why))] ?? 0) + 1;
  const strip = (w: string) => String(w).replace(/src\/[\w./-]+/g, '<file>').replace(/"[^"]{40,}"/g, '"..."').slice(0, 220);
  return { scored: latest.scored, fixed: latest.fixed, at: latest.at, failures, examples: misses.slice(0, 6).map((r: any) => strip(r.why)),
    history: hist.slice(-5, -1).map(h => `${h.fixed}/${h.scored}`).join(', ') };
}
