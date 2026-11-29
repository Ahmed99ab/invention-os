// Evolution Kernel, engine half. The watchdog and the patch pipeline run on GitHub (scripts/kernel/), so they keep
// working when the engine, the owner's computer and Claude Code are all down. This half keeps the record:
// incidents with bounded retries, the fixed repair playbook the engine can apply to itself, drills, the budget
// reading, and the model calls that write patches and find weaknesses (inside the engine's model budget).
import { parseJson } from '../agents/roles.js';
import type { Engine } from '../engine/engine.js';
import type { Evolution } from '../evolution/evolution.js';
import type { Mission } from '../types.js';
import { now, uid } from '../util.js';
import { LIMITS, NEVER, allowedPath } from './constitution.js';

export interface Incident {
  id: string; signature: string; source: string; category: string; status: 'open' | 'repairing' | 'resolved' | 'escalated';
  attempts: number; last_action: string | null; detail: Record<string, unknown>; first_seen: string; last_seen: string; resolved_at: string | null;
}

/** The watchdog reports what it saw and what it wants to do. The kernel decides whether a repair is still allowed. */
export async function reportIncident(engine: Engine, p: { signature: string; source: string; category: string; action?: string; outcome?: 'seen' | 'repaired' | 'resolved' | 'failed'; detail?: Record<string, unknown> }) {
  const st = engine.store;
  const sig = String(p.signature).slice(0, 300);
  let inc = (await st.list<Incident>('kernel_incidents', 'signature=?', [sig]))[0];
  const t = now();
  // "Resolved" for something that is not open is not news: no record, and no false recurrence count.
  if (p.outcome === 'resolved' && (!inc || inc.status === 'resolved')) return { id: inc?.id ?? null, status: 'resolved', attempts: inc?.attempts ?? 0, may_repair: true, recurrences: 0 };
  if (!inc) {
    inc = { id: uid('inc'), signature: sig, source: p.source, category: p.category, status: 'open', attempts: 0, last_action: null, detail: { history: [] }, first_seen: t, last_seen: t, resolved_at: null };
    await st.insert('kernel_incidents', inc as any);
  }
  const history = [...((inc.detail as any).history ?? []), { at: t, action: p.action ?? null, outcome: p.outcome ?? 'seen', ...(p.detail ?? {}) }].slice(-30);
  const week = Date.now() - 7 * 86400_000;
  const recurrences = history.filter((h: any) => h.outcome === 'resolved' && Date.parse(h.at) > week).length;
  let status = inc.status, attempts = inc.attempts;
  if (p.outcome === 'repaired') { attempts++; status = 'repairing'; }
  if (p.outcome === 'resolved') { status = 'resolved'; }
  if (p.outcome === 'seen' && status === 'resolved') { status = 'open'; attempts = 0; }
  if (p.outcome === 'failed' || attempts > LIMITS.repairsPerSignature || recurrences >= LIMITS.recurrencesPerWeek) status = 'escalated';
  await st.update('kernel_incidents', inc.id, { status, attempts, last_action: p.action ?? inc.last_action, detail: { ...inc.detail, history, last: p.detail ?? null }, last_seen: t, resolved_at: status === 'resolved' ? t : null, category: p.category });
  if (status === 'escalated' && inc.status !== 'escalated') {
    await st.insert('audit', { id: uid('aud'), actor: 'kernel', action: 'incident escalated', target: inc.id, detail: { signature: sig, attempts, recurrences }, created_at: t });
  }
  // The answer is binding for the watchdog: repair only while allowed.
  return { id: inc.id, status, attempts, may_repair: status !== 'escalated' && attempts < LIMITS.repairsPerSignature, recurrences };
}

/** Playbook repair the engine can apply to itself: failed events are retried once more; drill events are cleared. */
export async function requeueEvents(engine: Engine, maxEvents = 10, drillOnly = false) {
  const st = engine.store;
  // drillOnly: injected drill events, handled apart from real failures (an escalated real failure must not block a drill)
  const failed = await st.list<any>('events', drillOnly ? "status='failed' AND type='kernel.drill'" : "status='failed'", [], 'created_at DESC LIMIT 50');
  const out: { id: string; type: string; action: string }[] = [];
  for (const ev of failed.slice(0, maxEvents)) {
    const tries = Number((ev.payload ?? {}).kernel_retries ?? 0);
    if (tries >= 1 && ev.type !== 'kernel.drill') { out.push({ id: ev.id, type: ev.type, action: 'left failed (already retried once by the kernel)' }); continue; }
    await st.update('events', ev.id, { status: 'pending', attempts: 0, run_after: now(), payload: { ...(ev.payload ?? {}), kernel_retries: tries + 1 } });
    out.push({ id: ev.id, type: ev.type, action: 'requeued' });
  }
  const processed = out.some(o => o.action === 'requeued') ? await engine.tick(Math.min(5, out.length)) : 0;
  return { requeued: out.filter(o => o.action === 'requeued').length, processed, events: out };
}

/** Drill: break something on purpose, in a way the watchdog must notice and repair. */
export async function drill(engine: Engine, kind: string) {
  const m = (await engine.store.missions()).find((x: Mission) => x.status === 'active');
  if (!m) return { error: 'no active mission' };
  if (kind === 'failed_event') {
    const ev = await engine.store.emit(m.id, 'kernel.drill', { drill: true, injected_at: now() });
    await engine.store.update('events', ev.id, { status: 'failed', attempts: 3, error: 'drill: injected failure (the kernel must requeue this)' });
    return { injected: 'failed_event', event_id: ev.id };
  }
  return { error: `unknown drill ${kind}` };
}

/** Kernel model calls go through the engine's supervisor (same budget, same cost ledger) with a daily cap. */
async function kernelCall(engine: Engine, role: 'engineer' | 'chief_scientist', system: string, user: string, maxTokens: number) {
  const day = new Date(); day.setUTCHours(0, 0, 0, 0);
  // The cap counts the kernel's own reasoning calls (repairs, patches, weakness finding). Model benchmarking is
  // metered separately as kernel:benchmark and bounded by its own schedule (src/kernel/models.ts); counting it here
  // let one benchmark sweep use up the whole day's repair allowance (autonomy test, 2026-11-28 18:38 UTC).
  const used = Number((await engine.store.db.all<{ n: number }>(`SELECT COUNT(*) n FROM costs WHERE role IN ('kernel:engineer', 'kernel:chief_scientist') AND created_at >= ?`, [day.toISOString()]))[0]?.n ?? 0);
  if (used >= LIMITS.kernelCallsPerDay) throw new Error(`kernel daily model-call limit reached (${LIMITS.kernelCallsPerDay})`);
  const m = (await engine.store.missions()).find((x: Mission) => x.status === 'active') ?? (await engine.store.missions())[0];
  // Kernel work is critical (it may use the reserved part of each free allowance); the Engineer sees source code.
  const r = await engine.sup.call(role, m, { system, user, maxTokens }, { critical: true, kernel: true, dataClass: role === 'engineer' ? 'code' : 'research' });
  await engine.store.db.run(`UPDATE costs SET role=? WHERE rowid=(SELECT MAX(rowid) FROM costs)`, [`kernel:${role}`]);
  // Earlier kernel calls were booked to the active mission and counted in its cycle cap; they belong to no mission.
  await engine.store.db.run(`UPDATE costs SET mission_id=NULL, cycle=NULL WHERE role LIKE 'kernel:%' AND mission_id IS NOT NULL`);
  return r.text;
}

const CONSTITUTION_TEXT = `You work for the Evolution Kernel of Invention OS. You may never: ${NEVER.join('; ')}. Change only application code, tests, docs and lab plug-ins. Never weaken a test to make it pass. Every change must come with a test that fails before it and passes after it, or a measurement that shows the gain.`;

/** Write a patch: full new contents for at most LIMITS.patchFiles files. Paths are checked here and again,
 *  independently, by the guard job before anything is tested or published. */
export async function writePatch(engine: Engine, p: { kind?: 'repair' | 'development'; goal: string; diagnosis?: string; evidence?: string; files: { path: string; content: string }[]; tree?: string[] }) {
  try {
    const r: any = await writePatchSized(engine, p, { evidence: 6000, tree: 400, files: 40000 });
    // An edit whose "old" text is not in the file is sent back once with the reason.
    if (!r.ok && /does not match exactly once/.test(r.reason ?? '')) return writePatchSized(engine, { ...p, diagnosis: `${p.diagnosis ?? ''}\nYOUR PREVIOUS EDIT DID NOT APPLY: ${r.reason}. Copy "old" exactly from the current file.` }, { evidence: 6000, tree: 400, files: 40000 });
    return r;
  }
  catch (e) {
    const msg = (e as Error).message;
    // Too large for every approved free model: try once more with a compact request.
    if (/too large/i.test(msg)) return writePatchSized(engine, p, { evidence: 2500, tree: 60, files: 14000 });
    // A reply that is not valid JSON (run #21, 2026-11-29): asked once more, with the parser's error.
    if (/JSON/i.test(msg)) return writePatchSized(engine, { ...p, diagnosis: `${p.diagnosis ?? ''}\nYOUR PREVIOUS REPLY WAS NOT VALID JSON (${msg.slice(0, 160)}). Return only the JSON object; escape every backslash and quote inside strings.` }, { evidence: 6000, tree: 400, files: 40000 });
    throw e;
  }
}

async function writePatchSized(engine: Engine, p: Parameters<typeof writePatch>[1], sz: { evidence: number; tree: number; files: number }) {
  const text = await kernelCall(engine, 'engineer',
    `You are the Engineer of the Evolution Kernel. ${CONSTITUTION_TEXT}`,
    `GOAL: ${p.goal}\nDIAGNOSIS: ${p.diagnosis ?? 'none yet'}\nEVIDENCE (logs, failing output):\n${String(p.evidence ?? '').slice(-sz.evidence)}\n\nREPOSITORY FILES (paths):\n${(p.tree ?? []).slice(0, sz.tree).join('\n')}\n\nCURRENT CONTENTS OF THE RELEVANT FILES:\n${p.files.map(f => `--- ${f.path}\n${f.content}`).join('\n').slice(0, sz.files)}\n\nReturn JSON {"summary": string, "root_cause": string, "files": [{"path": string, "edits": [{"old": string, "new": string}]}], "test": string}. Each edit replaces the exact text "old", which must occur exactly once in the current file, with "new"; keep edits small and copy "old" character for character. For a NEW file give {"path": string, "content": string} with its complete contents instead. At most ${LIMITS.patchFiles} files; test names the test that proves the change.${p.kind === 'repair' ? ' This is a REPAIR: fix the cause in the source; never edit, delete or weaken a test (files under test/ are refused).' : ' Add or extend a test under test/ that checks the change.'}`,
    6000);
  const r = parseJson<any>(text);
  // Diff-based patches: the model returns small exact edits, applied here to the current contents, instead of
  // rewriting whole files (runs #16 to #22: whole-file rewrites by free models kept truncating or breaking the file).
  const files: { path: string; content: string }[] = [];
  for (const f of (Array.isArray(r?.files) ? r.files : []).slice(0, LIMITS.patchFiles)) {
    const path = String(f.path ?? '').replace(/^\.?\//, '');
    if (!Array.isArray(f.edits)) { files.push({ path, content: String(f.content ?? '') }); continue; }
    const cur = p.files.find(x => x.path === path);
    if (!cur) return { ok: false, reason: `edits for ${path}, a file whose contents were not given` };
    let content = cur.content;
    for (const e of f.edits.slice(0, 20)) {
      const old = String(e.old ?? ''), nw = String(e.new ?? '');
      const at = old ? content.indexOf(old) : -1;
      if (at < 0 || content.indexOf(old, at + 1) >= 0) return { ok: false, reason: `edit in ${path} does not match exactly once: ${old.slice(0, 120)}` };
      content = content.slice(0, at) + nw + content.slice(at + old.length);
    }
    files.push({ path, content });
  }
  const refused = files.filter((f: any) => !allowedPath(f.path)).map((f: any) => f.path);
  const size = files.reduce((n: number, f: any) => n + f.content.length, 0);
  if (refused.length) return { ok: false, refused, reason: 'patch touches protected or unknown paths' };
  const testEdits = p.kind === 'repair' ? files.filter((f: any) => f.path.startsWith('test/')).map((f: any) => f.path) : [];
  if (testEdits.length) return { ok: false, refused: testEdits, reason: 'a repair may not change tests' };
  if (!files.length) return { ok: false, reason: 'no files in the patch' };
  if (size > LIMITS.patchChars) return { ok: false, reason: `patch too large (${size} characters)` };
  return { ok: true, summary: String(r.summary ?? '').slice(0, 600), root_cause: String(r.root_cause ?? '').slice(0, 600), test: String(r.test ?? '').slice(0, 300), files };
}

/** Weakness finder: the whole system is in scope, including categories nobody listed. Findings become roadmap
 *  items through the existing Evolution Engine, which classifies risk and applies the approval gates. */
export async function findWeaknesses(engine: Engine, evolution: Evolution, context: Record<string, unknown>) {
  let text: string;
  try { text = await weaknessCall(engine, context, 30000, 3500); }
  catch (e) { if (!/too large/i.test((e as Error).message)) throw e; text = await weaknessCall(engine, context, 11000, 2000); }
  try { return await proposeWeaknesses(evolution, text); }
  catch (e) {
    // A reply cut off by the output limit (targeted run #16: "unterminated JSON") is asked for once more, shorter.
    if (!/JSON/i.test((e as Error).message)) throw e;
    return proposeWeaknesses(evolution, await weaknessCall(engine, context, 11000, 3000, true));
  }
}

function weaknessCall(engine: Engine, context: Record<string, unknown>, evidenceChars: number, maxTokens: number, short = false) {
  return kernelCall(engine, 'chief_scientist',
    `You are the self-assessment of Invention OS, an autonomous research and invention laboratory. ${CONSTITUTION_TEXT}`,
    `Assess the WHOLE system from the evidence below: architecture, code quality, tests, reliability, security posture, UI and UX, intelligence of the research loop, experimental capability, memory, automation, cost, and anything else you notice, including categories not on this list. Compare with the strongest external approaches in the evidence (global benchmarking), citing their URLs. Do not praise. Find the weaknesses that most limit the system's ability to produce new, measured knowledge on its own.
Return JSON {"weaknesses": [{"category": string, "title": string, "evidence": string, "external_reference": string|null, "impact": 1-5, "effort": 1-5, "measurable_check": string, "change_kind": "method"|"strategy"|"feature"|"architecture", "patchable": boolean, "files": [string]}]} with at most ${short ? '3 items, each field under 300 characters' : '5 items'}, most important first. measurable_check must be something a test or a benchmark can decide.${short ? ' Your previous reply was cut off: return only the JSON, nothing before or after it.' : ''}

EVIDENCE:
${JSON.stringify(context).slice(0, evidenceChars)}`, maxTokens);
}

async function proposeWeaknesses(evolution: Evolution, text: string) {
  const r = parseJson<any>(text);
  const items = (Array.isArray(r?.weaknesses) ? r.weaknesses : []).slice(0, 5);
  const out = [];
  for (const w of items) {
    const kind = ['method', 'strategy', 'feature', 'architecture'].includes(w.change_kind) ? w.change_kind : 'feature';
    const res = await evolution.propose({ kind, title: `[${String(w.category ?? 'other').slice(0, 40)}] ${String(w.title ?? '').slice(0, 200)}`, rationale: `${w.evidence ?? ''} External reference: ${w.external_reference ?? 'none'}. Check: ${w.measurable_check ?? ''}`.slice(0, 1500), metric: String(w.measurable_check ?? '').slice(0, 300), priority: (Number(w.impact) || 1) / Math.max(1, Number(w.effort) || 1), change: { patchable: !!w.patchable, files: (w.files ?? []).slice(0, 6), source: 'kernel weakness finder' } } as any, null);
    out.push({ title: w.title, category: w.category, kind, outcome: res.outcome, id: res.item.id, patchable: !!w.patchable, files: w.files ?? [], check: w.measurable_check });
  }
  return { found: items.length, proposals: out };
}

/** Everything the weakness finder and the watchdog need to judge the system, from the live record. */
export async function kernelContext(engine: Engine) {
  const st = engine.store;
  const missions = await st.missions();
  const m = missions.find((x: Mission) => x.status === 'active') ?? missions[0];
  const q = (sql: string, p: unknown[] = []) => st.db.all<any>(sql, p);
  return {
    missions: missions.map((x: Mission) => ({ id: x.id, title: x.title, status: x.status, cycle: x.cycle })),
    events: await q(`SELECT type, status, COUNT(*) n FROM events GROUP BY type, status`),
    stale_running_experiments: await q(`SELECT id, kind, updated_at FROM experiments WHERE status='running' AND updated_at < ?`, [new Date(Date.now() - 24 * 3600_000).toISOString()]),
    experiments: await q(`SELECT kind, status, COUNT(*) n FROM experiments GROUP BY kind, status`),
    compute_runs: await q(`SELECT split, status, COUNT(*) n FROM compute_runs GROUP BY split, status`),
    claims: await q(`SELECT status, COUNT(*) n FROM claims GROUP BY status`),
    hypotheses: await q(`SELECT status, COUNT(*) n FROM hypotheses GROUP BY status`),
    recent_errors: await q(`SELECT agent, action, rationale, created_at FROM decisions WHERE action LIKE 'error%' OR action LIKE '%failed%' ORDER BY rowid DESC LIMIT 15`),
    model_calls_today: (await q(`SELECT COUNT(*) n, SUM(usd) usd FROM costs WHERE created_at >= ?`, [new Date(new Date().setUTCHours(0, 0, 0, 0)).toISOString()]))[0],
    roadmap: await q(`SELECT title, status, change_kind, risk FROM evolution_items WHERE kind='proposal' ORDER BY rowid DESC LIMIT 20`),
    radar: await q(`SELECT title, detail FROM evolution_items WHERE kind='radar' ORDER BY rowid DESC LIMIT 25`),
    incidents: await q(`SELECT signature, category, status, attempts, last_seen FROM kernel_incidents ORDER BY last_seen DESC LIMIT 20`),
    budget: JSON.parse((await st.getSystem('kernel:budget')) ?? 'null'),
    model_cooldowns: await q(`SELECT key, value AS until FROM system WHERE key LIKE 'cooldown:%' AND value > ?`, [new Date().toISOString()]),
    active_mission: m ? { id: m.id, title: m.title } : null,
  };
}

/** Chat: a natural-language objective becomes a persistent task of the right kind, after the owner confirms.
 *  It can only create what the owner's own controls could create; nothing here changes policy or limits. */
export async function chat(engine: Engine, evolution: Evolution, body: { message?: string; confirm?: any }) {
  const st = engine.store;
  if (body.confirm) {
    const plan = body.confirm;
    if (plan.kind === 'research') {
      const mission = await st.createMission({ title: String(plan.title).slice(0, 200), problem: String(plan.problem).slice(0, 3000), constraints: [], policy: (await st.missions())[0]?.policy, domains: [], project_id: plan.project_id ?? null } as any);
      await st.emit(mission.id, 'cycle.start');
      await st.insert('audit', { id: uid('aud'), actor: 'owner', action: 'chat: research objective created', target: mission.id, detail: plan, created_at: now() });
      return { done: true, created: { kind: 'mission', id: mission.id } };
    }
    if (plan.kind === 'development' || plan.kind === 'benchmarking') {
      const res = await evolution.propose({ kind: 'feature', title: `[${plan.kind}] ${String(plan.title).slice(0, 200)}`, rationale: String(plan.problem).slice(0, 1500), metric: String(plan.success ?? '').slice(0, 300), priority: 3, change: { patchable: true, source: 'owner chat', files: [] } } as any, null);
      await st.insert('audit', { id: uid('aud'), actor: 'owner', action: `chat: ${plan.kind} objective created`, target: res.item.id, detail: plan, created_at: now() });
      return { done: true, created: { kind: 'roadmap item', id: res.item.id, status: res.outcome } };
    }
    return { error: 'unknown plan kind' };
  }
  const msg = String(body.message ?? '').slice(0, 4000);
  if (!msg) return { error: 'empty message' };
  const ctx = await kernelContext(engine);
  const text = await kernelCall(engine, 'chief_scientist',
    `You are Invention OS speaking with its owner. Answer from the evidence only, in the owner's language (Arabic by default). ${CONSTITUTION_TEXT}`,
    `OWNER: ${msg}\n\nSYSTEM STATE:\n${JSON.stringify(ctx).slice(0, 20000)}\n\nIf the owner states an objective, turn it into ONE persistent task: kind "research" (a new research mission), "experimentation" (research mission whose success is a measured experiment), "benchmarking" or "development" (a roadmap item for the Evolution Kernel). If it is a question, answer it. If it asks for something you may never do, say so and why.
Return JSON {"reply": string, "plan": null | {"kind": "research"|"experimentation"|"benchmarking"|"development", "title": string, "problem": string, "success": string}}.`, 1800);
  const r = parseJson<any>(text);
  const plan = r?.plan && r.plan.title ? { ...r.plan, kind: r.plan.kind === 'experimentation' ? 'research' : r.plan.kind } : null;
  return { reply: String(r?.reply ?? ''), plan, needs_confirmation: !!plan };
}
