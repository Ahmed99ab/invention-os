// Persistent research memory. Thin typed layer over SqlDb; JSON columns are (de)serialised here.
import type { SqlDb } from './sql.js';
import type { Project,
  MethodChange, Metrics,
  Approval, Claim, Critique, EngineEvent, EventType, Experiment, Gap, Hypothesis, Mission, Source,
} from '../types.js';
import { now, sha256, tokens, uid } from '../util.js';
import { clampStrategy, DEFAULT_STRATEGY, type StrategyParams } from '../engine/strategy.js';

const JSON_COLS: Record<string, string[]> = {
  missions: ['constraints', 'policy', 'domains', 'projects'],
  method_changes: ['baseline'],
  strategies: ['params', 'benchmarks'],
  evolution_items: ['detail'],
  releases: ['config', 'evidence'],
  audit: ['detail'],
  passkeys: ['transports'],
  lab_runs: ['spec', 'report'],
  compute_runs: ['metrics', 'baselines', 'env'],
  kernel_incidents: ['detail'],
  projects: ['objectives', 'budget', 'repos'],
  claims: ['source_ids'],
  hypotheses: ['parent_ids', 'required_capabilities', 'implementation', 'validation', 'proof', 'scores'],
  critiques: ['claim_ids'],
  events: ['payload'],
  history: ['next_questions', 'progress'],
};

function decode<T>(table: string, row: any): T {
  for (const c of JSON_COLS[table] ?? []) if (typeof row[c] === 'string') row[c] = JSON.parse(row[c]);
  return row as T;
}
function encode(table: string, obj: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = (JSON_COLS[table] ?? []).includes(k) ? JSON.stringify(v) : v;
  return out;
}

export class Store {
  constructor(readonly db: SqlDb) {}

  async migrate(schemaSql: string) { await this.db.exec(schemaSql); }

  // ---------- generic ----------
  async insert(table: string, obj: Record<string, unknown>) {
    const e = encode(table, obj);
    const cols = Object.keys(e);
    await this.db.run(
      `INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      Object.values(e),
    );
  }
  async update(table: string, id: string, patch: Record<string, unknown>) {
    const e = encode(table, patch);
    const cols = Object.keys(e);
    if (!cols.length) return;
    await this.db.run(`UPDATE ${table} SET ${cols.map(c => `${c}=?`).join(',')} WHERE id=?`, [...Object.values(e), id]);
  }
  async list<T>(table: string, where = '1=1', params: unknown[] = [], order = 'rowid'): Promise<T[]> {
    const rows = await this.db.all(`SELECT * FROM ${table} WHERE ${where} ORDER BY ${order}`, params);
    return rows.map(r => decode<T>(table, r));
  }
  async get<T>(table: string, id: string): Promise<T | null> {
    return (await this.list<T>(table, 'id=?', [id]))[0] ?? null;
  }

  // ---------- missions ----------
  async createMission(m: Omit<Mission, 'id' | 'created_at' | 'updated_at' | 'cycle' | 'status' | 'projects'> & { id?: string; projects?: Mission['projects'] }) {
    const mission: Mission = { status: 'active', cycle: 0, created_at: now(), updated_at: now(), projects: [], ...m, id: m.id ?? uid('mis') };
    await this.insert('missions', mission as any);
    return mission;
  }
  mission(id: string) { return this.get<Mission>('missions', id); }

  // ---------- projects (workspaces) ----------
  async createProject(p: { name: string; description?: string; objectives?: string[]; budget?: Project['budget']; sharing?: Project['sharing']; repos?: Project['repos'] }) {
    const row: Project = { id: uid('prj'), name: p.name.slice(0, 120), description: (p.description ?? '').slice(0, 4000), objectives: (p.objectives ?? []).slice(0, 20).map(String),
      status: 'active', budget: p.budget ?? {}, sharing: p.sharing ?? 'isolated', repos: p.repos ?? [], created_at: now(), updated_at: now() };
    await this.insert('projects', row as any);
    return row;
  }
  project(id: string) { return this.get<Project>('projects', id); }
  projects(status?: string) { return status ? this.list<Project>('projects', 'status=?', [status], 'created_at') : this.list<Project>('projects', '1=1', [], 'created_at'); }
  missionsOf(projectId: string) { return this.list<Mission>('missions', 'project_id=?', [projectId]); }
  async addDocument(d: { project_id: string; kind: string; title: string; url?: string | null; content: string }) {
    const content = d.content.slice(0, 400_000);
    const hash = await sha256(content);
    const dup = (await this.list<any>('documents', 'project_id=? AND content_hash=?', [d.project_id, hash]))[0];
    if (dup) return { ...dup, duplicate: true };
    const row = { id: uid('doc'), project_id: d.project_id, kind: d.kind, title: d.title.slice(0, 300), url: d.url ?? null, content, content_hash: hash, created_at: now() };
    await this.insert('documents', row);
    return row;
  }
  async searchDocuments(projectId: string, q: string, limit = 10) {
    const terms = [...tokens(q)].slice(0, 6).map(t => t.replace(/[اأإآٱ]/g, '_').replace(/[يىئ]/g, '_').replace(/[هة]/g, '_').replace(/[وؤ]/g, '_'));
    if (!terms.length) return [];
    const rows = await this.list<any>('documents', `project_id=? AND ${terms.map(() => "(LOWER(title) LIKE ? OR LOWER(content) LIKE ?)").join(' AND ')}`, [projectId, ...terms.flatMap(t => [`%${t}%`, `%${t}%`])], `created_at DESC LIMIT ${limit}`);
    return rows.map(d => {
      const i = Math.max(0, d.content.toLowerCase().indexOf(terms[0].replace(/_/g, '')));
      return { id: d.id, project_id: d.project_id, kind: d.kind, title: d.title, url: d.url, excerpt: d.content.slice(Math.max(0, i - 120), i + 280) };
    });
  }
  documents(projectId: string) { return this.list<any>('documents', 'project_id=?', [projectId], 'created_at'); }
  async spentProject(projectId: string, sinceIso: string) {
    const r = (await this.db.all<{ usd: number | null; calls: number }>('SELECT SUM(c.usd) usd, COUNT(*) calls FROM costs c JOIN missions m ON m.id=c.mission_id WHERE m.project_id=? AND c.created_at>=?', [projectId, sinceIso]))[0];
    return { usd: r?.usd ?? 0, calls: r?.calls ?? 0 };
  }
  missions() { return this.list<Mission>('missions'); }

  // ---------- evidence ----------
  async addSource(s: Omit<Source, 'id' | 'retrieved_at'>) {
    const existing = (await this.list<Source>('sources', `url=? AND IFNULL(content_hash,'')=IFNULL(?,'')`, [s.url, s.content_hash]))[0];
    if (existing) return existing;
    const src: Source = { ...s, id: uid('src'), retrieved_at: now() };
    await this.insert('sources', src as any);
    return src;
  }
  async addClaim(c: Omit<Claim, 'id' | 'created_at' | 'updated_at'>) {
    const claim: Claim = { ...c, id: uid('clm'), created_at: now(), updated_at: now() };
    await this.insert('claims', claim as any);
    return claim;
  }
  claims(missionId: string) { return this.list<Claim>('claims', 'mission_id=?', [missionId]); }
  /** Search accumulated research memory (claims, hypotheses, history) within one mission. */
  async searchMemory(missionId: string, q: string, limit = 20) {
    // Arabic spelling varies (أ/إ/ا, ى/ي, ة/ه, optional ال): those letters become single-character wildcards.
    const terms = [...tokens(q)].slice(0, 6).map(t => t.replace(/[اأإآٱ]/g, '_').replace(/[يىئ]/g, '_').replace(/[هة]/g, '_').replace(/[وؤ]/g, '_'));
    if (!terms.length) return { claims: [], hypotheses: [], history: [] };
    const like = (cols: string[]) => terms.map(() => `(${cols.map(c => `LOWER(IFNULL(${c},'')) LIKE ?`).join(' OR ')})`).join(' AND ');
    const params = (n: number) => terms.flatMap(t => Array(n).fill(`%${t}%`));
    return {
      claims: await this.list<Claim>('claims', `mission_id=? AND ${like(['text', 'quote', 'capability'])}`, [missionId, ...params(3)], `rowid DESC LIMIT ${limit}`),
      hypotheses: await this.list<Hypothesis>('hypotheses', `mission_id=? AND ${like(['title', 'mechanism', 'status_reason'])}`, [missionId, ...params(3)], `rowid DESC LIMIT ${limit}`),
      history: await this.list<any>('history', `mission_id=? AND ${like(['summary'])}`, [missionId, ...params(1)], `cycle DESC LIMIT ${limit}`),
    };
  }
  claimsFor(missionId: string, capability: string) {
    return this.list<Claim>('claims', 'mission_id=? AND capability=?', [missionId, capability]);
  }

  async openGap(missionId: string, question: string, capability: string | null, cycle: number, origin = 'analysis') {
    const dup = (await this.list<Gap>('gaps', "mission_id=? AND status='open' AND (question=? OR (capability IS NOT NULL AND capability=?))",
      [missionId, question, capability]))[0];
    if (dup) return dup;
    const g: Gap = { id: uid('gap'), mission_id: missionId, question, capability, status: 'open', created_cycle: cycle, resolved_cycle: null, origin };
    await this.insert('gaps', g as any);
    return g;
  }
  openGaps(missionId: string) { return this.list<Gap>('gaps', "mission_id=? AND status='open'", [missionId]); }

  // ---------- hypotheses ----------
  async addHypothesis(h: Hypothesis) { await this.insert('hypotheses', h as any); return h; }
  hypotheses(missionId: string, where = '1=1', params: unknown[] = []) {
    return this.list<Hypothesis>('hypotheses', `mission_id=? AND ${where}`, [missionId, ...params]);
  }
  async patchHypothesis(id: string, patch: Partial<Hypothesis>) {
    await this.update('hypotheses', id, { ...patch, updated_at: now() } as any);
  }
  async addCritique(c: Omit<Critique, 'id' | 'created_at'>) {
    const cr: Critique = { ...c, id: uid('crt'), created_at: now() };
    await this.insert('critiques', cr as any);
    return cr;
  }
  critiques(hypothesisId: string) { return this.list<Critique>('critiques', 'hypothesis_id=?', [hypothesisId]); }

  // ---------- experiments & approvals ----------
  async addExperiment(e: Omit<Experiment, 'id' | 'created_at' | 'updated_at'>) {
    const ex: Experiment = { ...e, id: uid('exp'), created_at: now(), updated_at: now() };
    await this.insert('experiments', ex as any);
    return ex;
  }
  experiments(missionId: string) { return this.list<Experiment>('experiments', 'mission_id=?', [missionId]); }
  async requestApproval(a: Omit<Approval, 'id' | 'status' | 'decided_at' | 'note'>) {
    const ap: Approval = { ...a, id: uid('apr'), status: 'pending', decided_at: null, note: null };
    await this.insert('approvals', ap as any);
    return ap;
  }
  approvals(status?: Approval['status']) {
    return status ? this.list<Approval>('approvals', 'status=?', [status]) : this.list<Approval>('approvals');
  }

  // ---------- audit ----------
  async decide(missionId: string | null, cycle: number | null, agent: string, action: string, rationale: string) {
    await this.insert('decisions', { id: uid('dec'), mission_id: missionId, cycle, agent, action, rationale, created_at: now() });
  }
  async addCost(c: { mission_id: string | null; cycle: number | null; role: string; provider: string; model: string; tokens_in: number; tokens_out: number; usd: number }) {
    await this.insert('costs', { id: uid('cst'), created_at: now(), ...c });
  }
  async spent(sinceIso: string, missionId?: string, cycle?: number): Promise<{ usd: number; calls: number }> {
    let where = 'created_at >= ?'; const p: unknown[] = [sinceIso];
    if (missionId) { where += ' AND mission_id=?'; p.push(missionId); }
    if (cycle !== undefined) { where += ' AND cycle=?'; p.push(cycle); }
    const r = (await this.db.all<{ usd: number | null; calls: number }>(`SELECT SUM(usd) usd, COUNT(*) calls FROM costs WHERE ${where}`, p))[0];
    return { usd: r?.usd ?? 0, calls: r?.calls ?? 0 };
  }
  async addArtifact(a: { mission_id: string; hypothesis_id: string | null; kind: string; name: string; content: string }) {
    await this.insert('artifacts', { id: uid('art'), created_at: now(), ...a });
  }
  async addHistory(missionId: string, cycle: number, summary: string, nextQuestions: string[], progress: Record<string, unknown> = {}) {
    await this.insert('history', { id: uid('his'), mission_id: missionId, cycle, summary, next_questions: nextQuestions, progress, created_at: now() });
  }

  // ---------- strategy library ----------
  async activeStrategy(): Promise<{ id: string | null; version: number; params: StrategyParams }> {
    const s = (await this.list<any>('strategies', "status='active'", [], 'version DESC LIMIT 1'))[0];
    return s ? { id: s.id, version: s.version, params: clampStrategy(s.params) } : { id: null, version: 0, params: { ...DEFAULT_STRATEGY } };
  }
  strategies() { return this.list<any>('strategies', '1=1', [], 'version DESC'); }
  async addStrategy(s: { name: string; params: Partial<StrategyParams>; status: 'active' | 'candidate'; parent_id?: string | null; rationale?: string }) {
    const version = Number((await this.db.all<{ v: number | null }>('SELECT MAX(version) v FROM strategies'))[0]?.v ?? 0) + 1;
    const row = { id: uid('stg'), version, name: s.name, params: clampStrategy(s.params), status: s.status, parent_id: s.parent_id ?? null, rationale: s.rationale ?? null, benchmarks: [], created_at: now(), activated_at: s.status === 'active' ? now() : null };
    await this.insert('strategies', row as any);
    return row;
  }
  async activateStrategy(id: string) {
    await this.db.run("UPDATE strategies SET status='retired' WHERE status='active'");
    await this.update('strategies', id, { status: 'active', activated_at: now() });
  }

  // ---------- self-improvement & metrics ----------
  methodChanges(missionId: string, status?: string) {
    return status ? this.list<MethodChange>('method_changes', 'mission_id=? AND status=?', [missionId, status])
                  : this.list<MethodChange>('method_changes', 'mission_id=?', [missionId], 'rowid DESC');
  }
  /** Prompt addenda in force for a role: adopted changes plus the one on trial. */
  async activeAddenda(missionId: string, role: string): Promise<string[]> {
    return (await this.list<MethodChange>('method_changes', "mission_id=? AND role=? AND status IN ('adopted','trial')", [missionId, role])).map(c => c.content);
  }
  async metrics(missionId: string, sinceCycle = 0): Promise<Metrics> {
    const one = async (sql: string, p: unknown[] = []) => Number((await this.db.all<{ n: number }>(sql, [missionId, ...p]))[0]?.n ?? 0);
    const sinceIso = sinceCycle > 0
      ? ((await this.db.all<{ t: string }>('SELECT MIN(created_at) t FROM decisions WHERE mission_id=? AND cycle>=?', [missionId, sinceCycle]))[0]?.t ?? now())
      : '1970-01-01';
    const verified = await one(`SELECT COUNT(*) n FROM claims c WHERE mission_id=? AND status='verified' AND updated_at>=?
      AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.kind='seed' AND c.source_ids LIKE '%'||s.id||'%' AND c.quote IS NULL)`, [sinceIso]);
    const cost = (await this.db.all<{ usd: number | null; calls: number }>('SELECT SUM(usd) usd, COUNT(*) calls FROM costs WHERE mission_id=? AND created_at>=?', [missionId, sinceIso]))[0];
    const calls = cost?.calls ?? 0;
    return {
      verified_discoveries: verified,
      experiments_passed: await one(`SELECT COUNT(*) n FROM experiments WHERE mission_id=? AND status='passed' AND updated_at>=?`, [sinceIso]),
      experiments_failed: await one(`SELECT COUNT(*) n FROM experiments WHERE mission_id=? AND status='failed' AND updated_at>=?`, [sinceIso]),
      validated_hypotheses: await one(`SELECT COUNT(*) n FROM hypotheses WHERE mission_id=? AND status='validated' AND updated_at>=?`, [sinceIso]),
      prototypes: await one(`SELECT COUNT(*) n FROM artifacts WHERE mission_id=? AND kind='prototype' AND created_at>=?`, [sinceIso]),
      infeasibility_proofs: await one(`SELECT COUNT(*) n FROM hypotheses WHERE mission_id=? AND status='blocked' AND proof!='[]' AND updated_at>=?`, [sinceIso]),
      model_calls: calls,
      usd: cost?.usd ?? 0,
      discoveries_per_10_calls: calls ? +((verified * 10) / calls).toFixed(3) : 0,
    };
  }

  // ---------- system switches, export, invention tree ----------
  async getSystem(key: string) { return (await this.db.all<{ value: string }>('SELECT value FROM system WHERE key=?', [key]))[0]?.value ?? null; }
  async setSystem(key: string, value: string) {
    await this.db.run('INSERT INTO system (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at', [key, value, now()]);
  }
  /** Full, provider-neutral export of every table as plain JSON. */
  async exportAll() {
    const tables = ['projects', 'documents', 'connections', 'missions', 'strategies', 'evolution_items', 'releases', 'audit', 'sources', 'claims', 'gaps', 'hypotheses', 'critiques', 'experiments', 'approvals', 'decisions', 'costs', 'artifacts', 'history', 'method_changes', 'events', 'lab_runs', 'lab_observations', 'compute_runs', 'kernel_incidents'];
    const out: Record<string, unknown[]> = {};
    for (const t of tables) out[t] = await this.list(t);
    return { format: 'invention-engine-export', version: 1, exported_at: now(), tables: out };
  }
  /**
   * The invention tree as a graph: problem -> hypotheses (lineage edges) -> evidence (supports / contradicts)
   * -> experiments. Built from stored records only; nothing is inferred for display.
   */
  async inventionTree(missionId: string) {
    const m = await this.mission(missionId); if (!m) return null;
    const hyps = await this.hypotheses(missionId);
    const claims = await this.claims(missionId);
    const exps = await this.experiments(missionId);
    const nodes: { id: string; type: string; label: string; status: string; data?: unknown }[] = [{ id: m.id, type: 'problem', label: m.title, status: m.status }];
    const edges: { from: string; to: string; type: string }[] = [];
    for (const h of hyps) {
      nodes.push({ id: h.id, type: 'hypothesis', label: h.title, status: h.status, data: { score: h.scores.composite ?? null, niche: h.niche, generation: h.generation, origin: h.origin, reason: h.status_reason } });
      if (h.parent_ids.length) for (const p of h.parent_ids) edges.push({ from: p, to: h.id, type: h.parent_ids.length > 1 ? 'crossover' : 'mutation' });
      else edges.push({ from: m.id, to: h.id, type: 'proposed' });
      for (const cap of h.required_capabilities) for (const c of claims.filter(c => c.capability === cap)) {
        const contradicts = c.effect === 'forbids' || c.status === 'refuted';
        edges.push({ from: c.id, to: h.id, type: contradicts ? 'contradicts' : 'supports' });
      }
    }
    const used = new Set(edges.map(e => e.from));
    for (const c of claims) if (used.has(c.id)) nodes.push({ id: c.id, type: 'evidence', label: c.text, status: c.status, data: { capability: c.capability, effect: c.effect, quote: c.quote } });
    for (const e of exps) {
      nodes.push({ id: e.id, type: 'experiment', label: `${e.kind}: ${e.metric}`, status: e.status, data: { threshold: e.success_threshold, metric_value: e.metric_value, result: e.result } });
      edges.push({ from: e.hypothesis_id, to: e.id, type: 'tested_by' });
    }
    return { mission: m.id, nodes, edges };
  }

  // ---------- event queue ----------
  async emit(missionId: string, type: EventType, payload: Record<string, unknown> = {}, delayMs = 0) {
    const ev: EngineEvent = {
      id: uid('evt'), mission_id: missionId, type, payload, status: 'pending', attempts: 0, error: null,
      run_after: new Date(Date.now() + delayMs).toISOString(), created_at: now(),
    };
    await this.insert('events', ev as any);
    return ev;
  }
  /** Due events, shared fairly: one per mission in turn (oldest first within each), so a busy mission's backlog
   *  cannot starve a newer mission (2026-11-29: a new mission waited 45 minutes behind two older ones). */
  async pendingEvents(limit: number) {
    const due = await this.list<EngineEvent>('events', "status='pending' AND run_after <= ?", [now()], `run_after LIMIT ${Math.floor(limit) * 25}`);
    const by = new Map<string, EngineEvent[]>();
    for (const e of due) by.set(e.mission_id, [...(by.get(e.mission_id) ?? []), e]);
    const out: EngineEvent[] = [];
    while (out.length < limit && [...by.values()].some(q => q.length)) for (const q of by.values()) { const e = q.shift(); if (e) out.push(e); if (out.length >= limit) break; }
    return out;
  }
}
