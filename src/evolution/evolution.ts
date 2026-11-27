// Evolution engine (runtime half). Holds the radar, the improvement roadmap, releases and the audit log,
// applies low-risk changes the autonomy policy allows, and rolls back automatically on regressions.
// The proposing and benchmarking half runs in scripts/evolve.ts (scheduled in GitHub Actions).
import type { Store } from '../store/store.js';
import { now, uid, tokens, jaccard } from '../util.js';
import { classify, ROADMAP_CAP, type ChangeKind, type ProposedChange } from './policy.js';
import type { Tier } from '../models/router.js';

export type Autonomy = 'auto' | 'approve' | 'off';
export type AutonomyPolicy = Record<ChangeKind, Autonomy>;

/** Defaults follow the owner's rule: low-risk improvements run on their own; major, costly or risky ones wait. */
export const DEFAULT_AUTONOMY: AutonomyPolicy = { model_adopt: 'auto', strategy: 'auto', method: 'auto', feature: 'approve', architecture: 'approve', permission: 'approve', spend: 'approve' };
/** Hard floor, enforced in code: these can never be set to 'auto', by anyone, through any API. */
export const NEVER_AUTO: ChangeKind[] = ['architecture', 'permission', 'spend'];

export interface AdoptedModel { id: string; model: string; tier: Tier; replaces?: string | null }
export interface RuntimeConfig { strategy_id: string | null; models: AdoptedModel[] }

export class Evolution {
  constructor(private store: Store, private notify: (msg: string) => Promise<void> = async () => {}) {}

  private async say(ar: string, en: string) { await this.notify(((await this.store.getSystem('ui_lang')) ?? 'ar') === 'en' ? en : ar); }

  async audit(actor: string, action: string, target: string | null, detail: unknown = {}) {
    await this.store.insert('audit', { id: uid('aud'), actor, action, target, detail, created_at: now() });
  }

  async autonomy(): Promise<AutonomyPolicy> {
    const raw = await this.store.getSystem('autonomy_policy');
    const p = { ...DEFAULT_AUTONOMY, ...(raw ? JSON.parse(raw) : {}) } as AutonomyPolicy;
    for (const k of NEVER_AUTO) if (p[k] === 'auto') p[k] = 'approve';
    return p;
  }

  /** Owner only (the Worker routes this from the signed-in owner, never from the evolution runner). */
  async setAutonomy(patch: Partial<Record<string, string>>) {
    const cur = await this.autonomy();
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_AUTONOMY)) throw new Error(`unknown change kind ${k}`);
      if (!['auto', 'approve', 'off'].includes(String(v))) throw new Error(`invalid level ${v}`);
      if (v === 'auto' && NEVER_AUTO.includes(k as ChangeKind)) throw new Error(`${k} always needs approval`);
      (cur as any)[k] = v;
    }
    await this.store.setSystem('autonomy_policy', JSON.stringify(cur));
    await this.audit('owner', 'autonomy policy changed', null, cur);
    return cur;
  }

  async config(): Promise<RuntimeConfig> {
    const models = JSON.parse((await this.store.getSystem('evolution:models')) ?? '[]');
    return { strategy_id: (await this.store.activeStrategy()).id, models };
  }

  async halted() { return (await this.store.getSystem('emergency_stop')) === 'on'; }

  // ---------------- radar ----------------
  async addRadar(items: { key: string; title: string; detail: Record<string, unknown> }[]) {
    let added = 0;
    for (const it of items.slice(0, 100)) {
      const exists = (await this.store.list<any>('evolution_items', "kind='radar' AND key=?", [it.key]))[0];
      if (exists) continue;
      await this.store.insert('evolution_items', { id: uid('evo'), kind: 'radar', key: it.key, title: String(it.title).slice(0, 300), detail: it.detail, change_kind: null, risk: null, status: 'new', score: null, created_at: now(), updated_at: now() });
      added++;
    }
    if (added) await this.audit('evolution', 'radar findings', null, { added });
    return added;
  }

  // ---------------- roadmap ----------------
  /** Classifies deterministically, de-duplicates, enforces the roadmap cap and routes to auto/approval. */
  async propose(p: ProposedChange & { priority?: number }, missionId: string | null) {
    const c = classify(p);
    const key = [...tokens(`${p.kind} ${p.title}`)].sort().join(' ');
    const all = await this.store.list<any>('evolution_items', "kind='proposal'");
    const dup = all.find(x => x.key === key || jaccard(new Set(x.key.split(' ')), new Set(key.split(' '))) > 0.7);
    if (dup) return { item: dup, outcome: 'duplicate' as const };
    const policy = await this.autonomy();
    const open = all.filter(x => ['open', 'testing', 'awaiting_approval', 'approved'].includes(x.status));
    let status: string;
    if (!c.allowed) status = 'rejected';
    else if (policy[p.kind] === 'off') status = 'dropped';
    else if (open.length >= ROADMAP_CAP) {
      // Anti-bloat: a new item enters only by displacing a lower-priority open one.
      const weakest = open.filter(x => x.status === 'open').sort((a, b) => (a.score ?? 0) - (b.score ?? 0))[0];
      if (!weakest || (weakest.score ?? 0) >= (p.priority ?? 0)) status = 'dropped';
      else { await this.store.update('evolution_items', weakest.id, { status: 'dropped', updated_at: now() }); status = c.risk === 'low' && policy[p.kind] === 'auto' ? 'open' : 'awaiting_approval'; }
    } else status = c.risk === 'low' && policy[p.kind] === 'auto' ? 'open' : 'awaiting_approval';
    const item = { id: uid('evo'), kind: 'proposal', key, title: p.title.slice(0, 300), detail: { ...p, classification: c }, change_kind: p.kind, risk: c.risk, status, score: p.priority ?? null, created_at: now(), updated_at: now() };
    await this.store.insert('evolution_items', item);
    if (status === 'awaiting_approval') {
      await this.store.requestApproval({ mission_id: missionId ?? 'system', kind: 'evolution', target_id: item.id, summary: `${p.title} (${p.kind}, ${c.reason}). ${p.rationale ?? ''}` });
    }
    await this.audit('evolution', `proposal ${status}`, item.id, { kind: p.kind, risk: c.risk, reason: c.reason });
    return { item, outcome: status };
  }

  async decideProposal(id: string, approved: boolean) {
    const it = await this.store.get<any>('evolution_items', id); if (!it) return;
    await this.store.update('evolution_items', id, { status: approved ? 'approved' : 'rejected', updated_at: now() });
    await this.audit('owner', approved ? 'approved proposal' : 'rejected proposal', id);
  }

  // ---------------- adoption, releases, rollback ----------------
  private async release(reason: string, config: RuntimeConfig, evidence: unknown) {
    const version = Number((await this.store.db.all<{ v: number | null }>('SELECT MAX(version) v FROM releases'))[0]?.v ?? 0) + 1;
    await this.store.db.run("UPDATE releases SET status='superseded' WHERE status='active'");
    const r = { id: uid('rel'), version, reason, config, evidence, status: 'active', created_at: now() };
    await this.store.insert('releases', r);
    return r;
  }

  /** Make sure a baseline release exists so the first change can be rolled back. */
  async ensureBaseline() {
    if (!(await this.store.list('releases')).length) await this.release('baseline', await this.config(), {});
  }

  /**
   * Apply a tested change. Allowed when it is low-risk and the policy says auto, or when the owner approved it.
   * The evidence (benchmark or evaluation numbers) is stored with the release.
   */
  async adopt(itemId: string, evidence: Record<string, unknown>) {
    if (await this.halted()) throw new Error('emergency stop is on');
    const it = await this.store.get<any>('evolution_items', itemId); if (!it || it.kind !== 'proposal') throw new Error('no such proposal');
    const p: ProposedChange = it.detail;
    const c = classify(p), policy = await this.autonomy();
    const permitted = it.status === 'approved' || (c.risk === 'low' && c.allowed && policy[p.kind] === 'auto' && ['open', 'testing'].includes(it.status));
    if (!permitted) throw new Error(`not permitted: ${c.reason}; policy ${policy[p.kind]}; status ${it.status}`);
    await this.ensureBaseline();
    const cfg = await this.config();
    if (p.kind === 'model_adopt') {
      const m: AdoptedModel = { id: `evo-${String(p.change.model).split('/').pop()}`.slice(0, 60), model: p.change.model, tier: p.change.tier, replaces: p.change.replaces ?? null };
      cfg.models = [...cfg.models.filter(x => x.tier !== m.tier || x.model !== m.model), m];
      await this.store.setSystem('evolution:models', JSON.stringify(cfg.models));
    } else if (p.kind === 'strategy') {
      const active = await this.store.activeStrategy();
      const s = await this.store.addStrategy({ name: p.title.slice(0, 80), params: { ...active.params, ...p.change.params }, status: 'candidate', parent_id: active.id, rationale: p.rationale });
      await this.store.activateStrategy(s.id);
      cfg.strategy_id = s.id;
    } else if (p.kind === 'method') {
      for (const m of await this.store.list<any>('missions', "status='active'")) {
        await this.store.insert('method_changes', { id: uid('mch'), mission_id: m.id, role: p.change.role, content: p.change.content, rationale: p.rationale ?? '', status: 'trial', baseline: await this.store.metrics(m.id), trial_from_cycle: m.cycle + 1, outcome: null, created_at: now() });
      }
    } else throw new Error(`${p.kind} changes are applied by a code release, not at runtime`);
    const rel = await this.release(`${p.kind}: ${p.title}`, cfg, evidence);
    await this.store.update('evolution_items', itemId, { status: 'adopted', updated_at: now() });
    await this.audit('evolution', 'adopted', itemId, { release: rel.version, evidence });
    await this.say(`Invention OS · تحسين ذاتي مطبّق (إصدار ${rel.version}): ${p.title}`, `Invention OS · self-improvement applied (release ${rel.version}): ${p.title}`);
    return rel;
  }

  /** A candidate strategy that won its benchmarks becomes active directly when the policy allows it. */
  async adoptStrategy(strategyId: string, evidence: Record<string, unknown>) {
    if (await this.halted()) throw new Error('emergency stop is on');
    await this.ensureBaseline();
    await this.store.activateStrategy(strategyId);
    const s = await this.store.get<any>('strategies', strategyId);
    const rel = await this.release(`strategy: v${s?.version} ${s?.name ?? ''}`, await this.config(), evidence);
    await this.audit('evolution', 'adopted strategy', strategyId, { release: rel.version, evidence });
    await this.say(`Invention OS · استراتيجية بحث جديدة مفعّلة (إصدار ${rel.version}) بعد فوزها في القياس: ${s?.name ?? ''}`, `Invention OS · new research strategy active (release ${rel.version}) after winning its benchmarks: ${s?.name ?? ''}`);
    return rel;
  }

  async rollback(actor: string, reason: string) {
    const rels = await this.store.list<any>('releases', '1=1', [], 'version DESC LIMIT 2');
    if (rels.length < 2) throw new Error('nothing to roll back to');
    const [cur, prev] = rels;
    await this.store.setSystem('evolution:models', JSON.stringify(prev.config.models ?? []));
    if (prev.config.strategy_id && prev.config.strategy_id !== cur.config.strategy_id) await this.store.activateStrategy(prev.config.strategy_id);
    await this.store.update('releases', cur.id, { status: 'rolled_back' });
    await this.store.update('releases', prev.id, { status: 'active' });
    const item = (await this.store.list<any>('evolution_items', "kind='proposal' AND status='adopted'", [], 'updated_at DESC LIMIT 1'))[0];
    if (item) await this.store.update('evolution_items', item.id, { status: 'rolled_back', updated_at: now() });
    await this.audit(actor, 'rollback', cur.id, { to: prev.version, reason });
    await this.say(`Invention OS · تراجع تلقائي إلى الإصدار ${prev.version}: ${reason}`, `Invention OS · rolled back to release ${prev.version}: ${reason}`);
    return prev;
  }

  /** Regression guard, run on the schedule: a newly adopted model that keeps failing is rolled back. */
  async healthCheck() {
    const cur = (await this.store.list<any>('releases', "status='active'"))[0];
    if (!cur || cur.reason === 'baseline' || !cur.reason.startsWith('model_adopt')) return null;
    const since = cur.created_at;
    for (const m of cur.config.models as AdoptedModel[]) {
      const fails = (await this.store.list<any>('decisions', "action LIKE 'model fallback%' AND rationale LIKE ? AND created_at >= ?", [`${m.id} %`, since])).length;
      const ok = (await this.store.list<any>('costs', 'model=? AND created_at >= ?', [m.model, since])).length;
      if (fails >= 5 && fails / (fails + ok) > 0.3) return this.rollback('evolution', `${m.id} failed ${fails} of ${fails + ok} calls since adoption`);
    }
    return null;
  }

  async overview() {
    const items = await this.store.list<any>('evolution_items', '1=1', [], 'updated_at DESC LIMIT 300');
    return {
      autonomy: await this.autonomy(),
      config: await this.config(),
      radar: items.filter(i => i.kind === 'radar').slice(0, 60),
      roadmap: items.filter(i => i.kind === 'proposal'),
      evals: items.filter(i => i.kind === 'eval').slice(0, 40),
      releases: await this.store.list<any>('releases', '1=1', [], 'version DESC LIMIT 30'),
      audit: await this.store.list<any>('audit', '1=1', [], 'rowid DESC LIMIT 60'),
      last_run: await this.store.getSystem('evolution:last_run'),
    };
  }

  async recordEval(key: string, title: string, detail: Record<string, unknown>, score: number) {
    const exists = (await this.store.list<any>('evolution_items', "kind='eval' AND key=?", [key]))[0];
    if (exists) { await this.store.update('evolution_items', exists.id, { detail, score, updated_at: now() }); return; }
    await this.store.insert('evolution_items', { id: uid('evo'), kind: 'eval', key, title, detail, change_kind: null, risk: null, status: 'done', score, created_at: now(), updated_at: now() });
  }
}
