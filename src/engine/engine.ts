// The research loop as an event-driven state machine. Each stage is one event; the scheduler
// processes pending events only, so an idle mission costs nothing.
//
//  cycle.start -> analyze -> research -> ideate -> feasibility -> debate -> score -> evolve
//              -> plan_experiments -> consolidate -> (next cycle.start, only if there is work)
import { ask, missionLanguage } from '../agents/roles.js';
import type { Store } from '../store/store.js';
import type { ResearchTools } from '../tools/research.js';
import type {
  Claim, EngineEvent, EventType, Experiment, ExperimentKind, Hypothesis, Mission, Validation,
} from '../types.js';
import { jaccard, normText, now, sha256, tokens, uid } from '../util.js';
import { sourceQuality } from '../tools/research.js';
import { checkFeasibility, infeasibilityReport } from './feasibility.js';
import { backprop, composite, duplicateOfRejected, elites, maxSimilarity, signature, uctSelect } from './search.js';
import { BudgetExceeded, type Role, type Supervisor } from './supervisor.js';
import { ResourcesExhausted } from '../models/router.js';
import { enqueueLab, labCatalogue } from '../lab/queue.js';
import { validateSpec, type ExperimentSpec } from '../lab/experiment.js';
import { hashSeed } from '../lab/rng.js';
import { DEFAULT_STRATEGY, sampleDomains, type StrategyParams } from './strategy.js';
import { similarity } from './search.js';
import { silent, type Notifier } from '../tools/notify.js';
import { classify } from '../evolution/policy.js';
import { Evolution } from '../evolution/evolution.js';
import type { MethodChange } from '../types.js';
import { planCompute } from '../compute/compute.js';
import { benchmarkFor } from '../compute/benchmarks.js';

const NEXT: Partial<Record<EventType, EventType>> = {
  'cycle.start': 'analyze', analyze: 'research', research: 'ideate', ideate: 'feasibility',
  feasibility: 'debate', debate: 'score', score: 'evolve', evolve: 'plan_experiments', plan_experiments: 'consolidate',
};

export interface EngineOptions {
  cycleIntervalMs?: number;      // delay before the next cycle when there is still work
  maxGapsPerCycle?: number;
  maxExperimentsPerCycle?: number;
  log?: (msg: string) => void;
  notifier?: Notifier;
  methodReviewEvery?: number;    // cycles between self-improvement proposals
  trialCycles?: number;          // cycles a method change runs before it is adopted or reverted
  rollCycleOnCap?: boolean;      // continue in the next cycle when the per-cycle call cap is hit mid-cycle (production)
}

interface ProposedHypothesis {
  title: string; mechanism: string; required_capabilities: string[]; implementation: string[];
  validation: Validation; niche: string; cross_domain?: string | null; new_capabilities?: { capability: string; question: string }[];
}

/** Longest a stage waits for resources before it is tried again. */
export const MAX_PARK_MS = 3600_000;

export class Engine {
  private log: (m: string) => void;
  private notifier: Notifier;
  /** Active research strategy, reloaded before every event (the strategy library can change between events). */
  private S: StrategyParams = { ...DEFAULT_STRATEGY };
  constructor(
    readonly store: Store,
    readonly sup: Supervisor,
    readonly tools: ResearchTools,
    readonly opts: EngineOptions = {},
  ) { this.log = opts.log ?? (() => {}); this.notifier = opts.notifier ?? silent; }

  /**
   * A mission whose per-cycle call allowance runs out mid-cycle used to park forever: the counter only resets when a
   * new cycle starts, and a new cycle starts only after the current one finishes (2026-11-29: the TSP mission sat at
   * "cycle call cap 40" and its compute experiment could never be planned). The cycle is closed instead and the work
   * continues in the next one, at most once per MAX_PARK_MS per mission, so the cap still paces spending; daily and
   * global caps are unchanged. Returns false when a roll happened too recently (the caller parks the stage as before).
   */
  async rollCycle(m: Mission, reason: string): Promise<boolean> {
    const key = `cycle_roll:${m.id}`;
    const last = Date.parse((await this.store.getSystem(key)) ?? '');
    if (Number.isFinite(last) && Date.now() - last < MAX_PARK_MS) return false;
    await this.store.setSystem(key, now());
    await this.store.decide(m.id, m.cycle, 'supervisor', 'cycle allowance spent', `${reason}; the unfinished work continues in cycle ${m.cycle + 1}`);
    m.cycle += 1;
    await this.store.update('missions', m.id, { cycle: m.cycle, updated_at: now() });
    await this.store.decide(m.id, m.cycle, 'chief_scientist', 'start cycle', `cycle ${m.cycle} (continues cycle ${m.cycle - 1})`);
    return true;
  }

  async startCycle(missionId: string) { return this.store.emit(missionId, 'cycle.start'); }

  /** Process up to `limit` pending events. Called by the cron trigger and by tests. */
  async tick(limit = 20): Promise<number> {
    if ((await this.store.getSystem('emergency_stop')) === 'on') { this.log('emergency stop is on; nothing runs'); return 0; }
    // Parked work is re-checked at least hourly: another free provider may have become available long before the
    // exhausted one resets (2026-11-28: a mission parked until midnight sat idle for 12 hours with Groq ready).
    await this.store.db.run(`UPDATE events SET run_after=? WHERE status='pending' AND run_after > ?`, [new Date(Date.now() + MAX_PARK_MS).toISOString(), new Date(Date.now() + MAX_PARK_MS).toISOString()]);
    const events = await this.store.pendingEvents(limit);
    let n = 0;
    for (const ev of events) {
      const mission = await this.store.mission(ev.mission_id);
      if (!mission || mission.status !== 'active') { await this.store.update('events', ev.id, { status: 'done', error: 'mission not active' }); continue; }
      try {
        await this.handle(ev, mission);
        await this.store.update('events', ev.id, { status: 'done' });
        const next = NEXT[ev.type];
        if (next) await this.store.emit(mission.id, next, ev.payload);
      } catch (e) {
        const msg = (e as Error).message;
        if (this.opts.rollCycleOnCap && e instanceof BudgetExceeded && /^cycle call cap/.test(msg) && await this.rollCycle(mission, msg)) {
          // The cycle's allowance is spent mid-pipeline: the stage resumes where it stopped, counted in the next cycle.
          await this.store.update('events', ev.id, { status: 'done', error: msg });
          await this.store.emit(mission.id, ev.type, ev.payload);
        } else if (e instanceof BudgetExceeded || e instanceof ResourcesExhausted) {
          // Budget and quota stops are not failures: the state is already saved; park the stage until
          // resources return (quota reset or cooldown end) and resume exactly here.
          const delay = Math.min(MAX_PARK_MS, e instanceof ResourcesExhausted ? Math.max(60_000, Date.parse(e.until) - Date.now()) : 24 * 3600_000);
          await this.store.update('events', ev.id, { status: 'deferred', error: msg });
          await this.store.decide(mission.id, mission.cycle, 'supervisor', `paused ${ev.type}`, `${msg} — resumes ${new Date(Date.now() + delay).toISOString()}`);
          await this.store.emit(mission.id, ev.type, ev.payload, delay);
        } else {
          const attempts = ev.attempts + 1;
          await this.store.update('events', ev.id, { status: attempts >= 3 ? 'failed' : 'pending', attempts, error: msg, run_after: new Date(Date.now() + 60_000 * attempts).toISOString() });
          await this.store.decide(mission.id, mission.cycle, 'supervisor', `error in ${ev.type}`, msg);
        }
        this.log(`[${ev.type}] ${msg}`);
      }
      n++;
    }
    return n;
  }

  /** Run events until the queue is empty or nothing is due (used by the CLI and tests). */
  async drain(maxEvents = 200) {
    let total = 0;
    while (total < maxEvents) { const n = await this.tick(10); if (!n) break; total += n; }
    return total;
  }

  private async handle(ev: EngineEvent, m: Mission) {
    this.S = (await this.store.activeStrategy()).params;
    this.log(`cycle ${m.cycle} · ${ev.type}`);
    switch (ev.type) {
      case 'cycle.start': return this.cycleStart(m);
      case 'analyze': return this.analyze(m);
      case 'research': return this.research(m);
      case 'ideate': return this.ideate(m);
      case 'feasibility': return this.feasibility(m);
      case 'debate': return this.debate(m);
      case 'score': return this.score(m);
      case 'evolve': return this.evolve(m);
      case 'plan_experiments': return this.planExperiments(m);
      case 'consolidate': return this.consolidate(m);
      case 'experiment.result': return this.experimentResult(m, ev.payload as any);
      case 'approval.decided': return this.approvalDecided(m, ev.payload as any);
      case 'kernel.drill': return;   // an event the Evolution Kernel's drill breaks on purpose, then repairs
    }
  }

  // ------------------------------------------------------------------ stages

  private async cycleStart(m: Mission) {
    m.cycle += 1;
    await this.store.update('missions', m.id, { cycle: m.cycle, updated_at: now() });
    await this.store.decide(m.id, m.cycle, 'chief_scientist', 'start cycle', `cycle ${m.cycle}`);
  }

  private async ledgerSummary(m: Mission) {
    const claims = await this.store.claims(m.id);
    const hyps = await this.store.hypotheses(m.id);
    return {
      claims: claims.map(c => ({ id: c.id, status: c.status, capability: c.capability, effect: c.effect, text: c.text })),
      open_gaps: (await this.store.openGaps(m.id)).map(g => ({ question: g.question, capability: g.capability })),
      alive: hyps.filter(h => !['blocked', 'rejected', 'failed'].includes(h.status))
        .map(h => ({ id: h.id, title: h.title, status: h.status, composite: h.scores.composite, caps: h.required_capabilities })),
      rejected: hyps.filter(h => ['blocked', 'rejected', 'failed'].includes(h.status))
        .map(h => ({ title: h.title, status: h.status, reason: h.status_reason })),
      known_capabilities: [...new Set(claims.map(c => c.capability).filter(Boolean))],
    };
  }

  /**
   * Read-only ingestion of the project's material, once per item, recorded as evidence: repositories linked to the
   * mission or its project (live from GitHub, or the imported copy when GitHub is unreachable) and every document
   * imported into the project (technical documents, papers, files, notes).
   */
  private async inspectProjects(m: Mission) {
    const project = m.project_id ? await this.store.project(m.project_id) : null;
    const docs = project ? await this.store.documents(project.id) : [];
    const repos = [...(m.projects ?? []), ...(project?.repos ?? []).filter(r => !(m.projects ?? []).some(x => x.repo === r.repo))];
    const seen = new Set((await this.store.list<any>('sources', "mission_id=? AND kind IN ('repo','doc')", [m.id])).map(s => s.title));
    for (const p of repos) {
      if (seen.has(p.repo)) continue;
      let doc;
      try { doc = await this.tools.inspectRepo(p.repo); } catch (e) {
        const copy = docs.find(d => d.kind === 'repo' && (d.title === p.repo || String(d.url ?? '').toLowerCase().endsWith(`/${p.repo.toLowerCase()}`)));
        if (!copy) { await this.store.decide(m.id, m.cycle, 'explorer', 'project not reachable', `${p.repo}: ${(e as Error).message}`); continue; }
        doc = { url: copy.url ?? `https://github.com/${p.repo}`, title: p.repo, text: copy.content };
      }
      await this.ingest(m, p.repo, doc.url, doc.text, 'repo', `the owner's existing project "${p.name}"`, `project.${p.name.toLowerCase().replace(/\W+/g, '_')}`, p.notes ?? null);
    }
    for (const d of docs) {
      if (d.kind === 'repo' || seen.has(`doc:${d.id}`)) continue;
      await this.ingest(m, `doc:${d.id}`, d.url ?? `document:${d.id}`, d.content, 'doc', `the ${d.kind} "${d.title}" imported into the owner's project`, `doc.${d.title.toLowerCase().replace(/\W+/g, '_').slice(0, 40)}`, null);
    }
  }

  private async ingest(m: Mission, title: string, url: string, text: string, kind: 'repo' | 'doc', what: string, capPrefix: string, notes: string | null) {
    const src = await this.store.addSource({ mission_id: m.id, url, title, kind, content_hash: await sha256(text), excerpt: text.slice(0, 300), quality: kind === 'repo' ? 0.9 : 0.7 });
    await this.store.addArtifact({ mission_id: m.id, hypothesis_id: null, kind: 'project_inspection', name: title, content: text.slice(0, 20000) });
    const r = await ask<{ claims: { text: string; capability: string; effect: 'enables' | 'forbids' | 'limits'; quote: string }[] }>(this.sup, 'protocol_researcher', m,
      `This is ${what}. List what it establishes that matters for the mission (capabilities, limits, facts, results), as atomic claims with capability keys "${capPrefix}.<thing>" and a verbatim quote from the material.
Return {"claims":[{"text","capability","effect","quote"}]}.`, { notes, material: text.slice(0, 14000) }, 2000);
    for (const c of r.claims ?? []) {
      const ok = !!c.quote && normText(text).includes(normText(c.quote));
      await this.store.addClaim({ mission_id: m.id, text: c.text, status: ok ? 'verified' : 'assumption', capability: c.capability, effect: c.effect, quote: c.quote ?? null, source_ids: [src.id], verify_url: null });
    }
    await this.store.decide(m.id, m.cycle, 'explorer', kind === 'repo' ? 'inspected project' : 'read document', `${title}: ${(r.claims ?? []).length} claims`);
  }

  /**
   * Cross-project intelligence. Verified evidence from other projects that allow sharing is matched against this
   * mission's open questions and the capabilities its live ideas need. A match is recorded as a connection and,
   * when it covers a needed capability, the evidence is carried over with its quote and source.
   */
  private async crossProject(m: Mission) {
    if (!m.project_id) return 0;
    const here = await this.store.project(m.project_id);
    if (!here || !['receive', 'both'].includes(here.sharing)) return 0;
    const donors = (await this.store.projects('active')).filter(p => p.id !== here.id && ['share', 'both'].includes(p.sharing));
    if (!donors.length) return 0;
    const gaps = await this.store.openGaps(m.id);
    const needed = new Set((await this.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible','testing')")).flatMap(h => h.required_capabilities));
    const mine = await this.store.claims(m.id);
    let n = 0;
    for (const donor of donors) {
      for (const dm of await this.store.missionsOf(donor.id)) {
        for (const c of (await this.store.claims(dm.id)).filter(c => c.status === 'verified' && c.quote)) {
          const ct = tokens(`${c.text} ${c.capability ?? ''}`);
          if (c.capability && needed.has(c.capability) && !mine.some(x => x.capability === c.capability && x.status === 'verified')) {
            await this.store.addClaim({ mission_id: m.id, text: `[${donor.name}] ${c.text}`, status: 'verified', capability: c.capability, effect: c.effect, quote: c.quote, source_ids: c.source_ids, verify_url: c.verify_url });
            await this.store.db.run('INSERT OR IGNORE INTO connections (id, from_project, to_project, from_claim, to_kind, to_id, score, note, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
              [uid('con'), donor.id, here.id, c.id, 'capability', c.capability, 1, `evidence carried over for ${c.capability}`, now()]);
            await this.store.decide(m.id, m.cycle, 'explorer', 'cross-project evidence', `${donor.name}: ${c.text}`);
            n++; continue;
          }
          for (const g of gaps) {
            const score = jaccard(ct, tokens(`${g.question} ${g.capability ?? ''}`));
            if (score < 0.25) continue;
            if ((await this.store.list<any>('connections', 'from_claim=? AND to_id=?', [c.id, g.id])).length) continue;
            await this.store.db.run('INSERT INTO connections (id, from_project, to_project, from_claim, to_kind, to_id, score, note, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
              [uid('con'), donor.id, here.id, c.id, 'gap', g.id, +score.toFixed(3), `may answer: ${g.question}`.slice(0, 300), now()]);
            await this.store.decide(m.id, m.cycle, 'explorer', 'cross-project connection', `${donor.name} has verified "${c.text}" which may answer "${g.question}" (similarity ${score.toFixed(2)})`);
            n++;
          }
        }
      }
    }
    return n;
  }


  private async analyze(m: Mission) {
    await this.inspectProjects(m);
    const ctx = await this.ledgerSummary(m);
    const last = (await this.store.list<any>('history', 'mission_id=?', [m.id], 'cycle DESC LIMIT 1'))[0];
    const r = await ask<{ gaps: { question: string; capability?: string | null }[]; focus: string }>(this.sup, 'chief_scientist', m,
      `Identify the most important knowledge gaps blocking progress. A gap is a precise factual question whose answer would change which hypotheses are feasible. Tie each gap to a capability key (dot.separated, reuse known_capabilities where possible). Do not re-ask questions already answered by verified claims.
Return {"focus": string, "gaps": [{"question": string, "capability": string|null}]} with at most 5 gaps.`,
      { ...ctx, last_cycle: last ?? null });
    for (const g of r.gaps ?? []) await this.store.openGap(m.id, g.question, g.capability ?? null, m.cycle);
    await this.store.decide(m.id, m.cycle, 'chief_scientist', 'analyze', r.focus ?? '');
    await this.blindSpots(m);
  }

  /**
   * Blind-spot detector. Code first finds what is structurally uncovered (niches with no idea, constraints
   * no idea addresses, live ideas resting on unverified assumptions); then a critic looks for overlooked
   * questions, hidden assumptions and unexplored opportunities beyond that. Every blind spot becomes a
   * research question tagged origin=blind_spot, so its yield (resolved, led to live ideas) is measurable.
   */
  private async blindSpots(m: Mission) {
    const hyps = await this.store.hypotheses(m.id);
    const claims = await this.store.claims(m.id);
    const alive = hyps.filter(h => !['blocked', 'rejected', 'failed'].includes(h.status));
    const covered = new Set(hyps.map(h => h.niche));
    const structural = {
      uncovered_niches: m.domains.filter(d => !covered.has(d)),
      assumptions_live_ideas_rest_on: [...new Set(alive.flatMap(h => h.required_capabilities))]
        .filter(cap => !claims.some(c => c.capability === cap && c.status === 'verified'))
        .slice(0, 10),
      open_questions: (await this.store.openGaps(m.id)).map(g => g.question).slice(0, 15),
    };
    const r = await ask<{ blind_spots: { kind: 'question' | 'assumption' | 'opportunity'; text: string; why: string; capability?: string | null }[] }>(this.sup, 'devils_advocate', m,
      `Find the lab's blind spots: questions nobody has asked, assumptions everyone is making without evidence (including about the problem framing itself), and opportunities no idea explores (other user groups, other channels, other times, adjacent problems). Use the structural findings, and go beyond them. Do not repeat open_questions.
Return {"blind_spots":[{"kind":"question|assumption|opportunity","text": <phrased as a research question>,"why": string,"capability": string|null}]} with at most 4 items.`,
      { problem: m.problem, constraints: m.constraints, structural, ideas: alive.map(h => ({ title: h.title, niche: h.niche, caps: h.required_capabilities })) });
    let n = 0;
    for (const b of r.blind_spots ?? []) {
      if (!b?.text) continue;
      await this.store.openGap(m.id, b.text, b.capability ?? null, m.cycle, 'blind_spot');
      await this.store.decide(m.id, m.cycle, 'devils_advocate', `blind spot (${b.kind})`, `${b.text} — ${b.why}`);
      n++;
    }
    if (structural.uncovered_niches.length) await this.store.decide(m.id, m.cycle, 'explorer', 'uncovered niches', structural.uncovered_niches.join(', '));
    return n;
  }

  /**
   * Research: verify claims against real sources. A claim is only marked verified if its quote is found
   * verbatim (after whitespace/case normalisation) in text the engine fetched itself.
   */
  private async research(m: Mission) {
    const claims = await this.store.claims(m.id);
    const gaps = await this.prioritiseGaps(m, this.opts.maxGapsPerCycle ?? this.S.maxGapsPerCycle);

    // 1. Desk verification of unverified claims that name a URL (seeded or previously found).
    const toVerify = claims.filter(c => c.status === 'assumption' && c.verify_url).slice(0, 4);
    for (const c of toVerify) await this.verifyClaimAtUrl(m, c);

    // 2. Deep research on the highest-value gaps.
    for (const gap of gaps) await this.deepResearch(m, gap);
  }

  /**
   * Autonomous multi-step research on one question. Each hop: the researcher decides what to read
   * (documentation URLs, scholarly and code search queries), sources are gathered in parallel and
   * de-duplicated, accumulated memory is included, claims are extracted with verbatim quotes and verified
   * against the fetched text, contradictions are flagged, and the researcher decides whether evidence is
   * sufficient or which references and new queries to follow next. Stops when resolved, when the
   * researcher judges evidence sufficient, after `researchHops`, or when the budget gate stops it.
   */
  private async deepResearch(m: Mission, gap: { id: string; question: string; capability: string | null; attempts?: number }) {
    type Doc = { url: string; title: string; text: string; kind: 'doc' | 'paper' | 'repo' | 'memory'; quality: number };
    const read = new Map<string, Doc>();
    let next: { urls: string[]; paper_queries: string[]; repo_queries: string[] } | null = null;
    let resolved = false;
    const memory = await this.store.searchMemory(m.id, `${gap.question} ${gap.capability ?? ''}`, 8);
    const memoryNotes = memory.claims.map(c => ({ id: c.id, status: c.status, text: c.text }));

    for (let hop = 1; hop <= this.S.researchHops && !resolved; hop++) {
      const plan = next ?? await ask<{ urls: string[]; paper_queries: string[]; repo_queries: string[] }>(this.sup, 'protocol_researcher', m,
        `Plan research for this question. Prefer official documentation URLs on these domains: ${m.policy.fetchAllowlist.join(', ')}. Also search scholarly literature and code where useful.
Return {"urls": [<=3 urls], "paper_queries": [<=2], "repo_queries": [<=2]}.`, { gap, already_known: memoryNotes });
      const fresh: Doc[] = [];
      const add = (d: Doc) => { if (d.url && !read.has(d.url)) { read.set(d.url, d); fresh.push(d); } };
      await Promise.all([
        ...(plan.urls ?? []).slice(0, 3).filter(u => !read.has(u)).map(async url => {
          try { const d = await this.tools.fetchDoc(url); add({ ...d, kind: 'doc', quality: sourceQuality(url, 'doc') }); } catch (e) { this.log(`fetch failed ${url}: ${(e as Error).message}`); }
        }),
        ...(plan.paper_queries ?? []).slice(0, 2).map(async q => {
          try { for (const h of await this.tools.searchPapers(q, 3)) add({ url: h.url, title: h.title, text: h.summary, kind: 'paper', quality: sourceQuality(h.url, 'paper', h.meta) }); } catch { /* source down */ }
        }),
        ...(plan.repo_queries ?? []).slice(0, 2).map(async q => {
          try { for (const h of await this.tools.searchRepos(q, 3)) add({ url: h.url, title: h.title, text: `${h.summary} ${JSON.stringify(h.meta)}`, kind: 'repo', quality: sourceQuality(h.url, 'repo', h.meta) }); } catch { /* source down */ }
        }),
      ]);
      await this.store.decide(m.id, m.cycle, 'protocol_researcher', `research hop ${hop}`, `${gap.question} — read ${fresh.length} new sources${fresh.length ? `: ${fresh.slice(0, 4).map(d => d.title || d.url).join('; ')}` : ''}`);
      if (!fresh.length) break;

      const r = await ask<{ claims: { text: string; capability: string; effect: 'enables' | 'forbids' | 'limits'; quote: string; url: string }[]; sufficient: boolean; follow_up?: { urls?: string[]; paper_queries?: string[]; repo_queries?: string[] }; new_questions?: string[] }>(
        this.sup, 'protocol_researcher', m,
        `Extract atomic claims that answer the question. Each claim needs a verbatim quote (<= 300 chars) copied exactly from one document, and that document's url.
Then decide: is the evidence now sufficient to answer the question? If not, which references mentioned in these documents, or which new searches, should be followed next?
Return {"claims":[{"text","capability","effect":"enables|forbids|limits","quote","url"}], "sufficient": boolean, "follow_up": {"urls":[],"paper_queries":[],"repo_queries":[]}, "new_questions": [<=2 related questions worth a separate investigation]}.`,
        { gap, already_known: memoryNotes, documents: fresh.sort((a, b) => b.quality - a.quality).map(d => ({ url: d.url, title: d.title, kind: d.kind, quality: d.quality, text: d.text.slice(0, 6000) })) }, 2500);

      for (const c of r.claims ?? []) {
        const doc = read.get(c.url);
        const ok = !!doc && !!c.quote && normText(doc.text).includes(normText(c.quote));
        const src = doc ? await this.store.addSource({ mission_id: m.id, url: doc.url, title: doc.title, kind: doc.kind === 'memory' ? 'doc' : doc.kind, content_hash: await sha256(doc.text), excerpt: c.quote?.slice(0, 300) ?? null, quality: doc.quality }) : null;
        const cap = c.capability ?? gap.capability;
        const claim = await this.store.addClaim({ mission_id: m.id, text: c.text, status: ok ? 'verified' : 'assumption', capability: cap, effect: c.effect, quote: c.quote ?? null, source_ids: src ? [src.id] : [], verify_url: c.url ?? null });
        if (!ok) await this.store.decide(m.id, m.cycle, 'protocol_researcher', 'quote not found', `claim kept as assumption: ${c.text}`);
        else await this.detectContradiction(m, claim);
        if (ok && cap === gap.capability) resolved = true;
      }
      for (const q of (r.new_questions ?? []).slice(0, 2)) await this.store.openGap(m.id, q, null, m.cycle);
      if (r.sufficient && (r.claims ?? []).length) resolved = resolved || !gap.capability;
      if (resolved || r.sufficient) break;
      const fu = r.follow_up ?? {};
      if (!(fu.urls?.length || fu.paper_queries?.length || fu.repo_queries?.length)) break;
      next = { urls: fu.urls ?? [], paper_queries: fu.paper_queries ?? [], repo_queries: fu.repo_queries ?? [] };
    }
    if (resolved) await this.store.update('gaps', gap.id, { status: 'resolved', resolved_cycle: m.cycle });
    else await this.failedAttempt(m, gap);
  }

  /** Contradiction detection: verified claims about the same capability that point opposite ways. */
  private async detectContradiction(m: Mission, c: Claim) {
    if (!c.capability || !c.effect) return;
    const opposite = (await this.store.claimsFor(m.id, c.capability)).filter(o => o.id !== c.id && o.status === 'verified' &&
      ((o.effect === 'forbids') !== (c.effect === 'forbids')));
    if (!opposite.length) return;
    await this.store.decide(m.id, m.cycle, 'devils_advocate', 'contradiction detected', `"${c.text}" vs "${opposite[0].text}" (${c.capability}). Until resolved, the forbidding claim wins in feasibility checks.`);
    await this.store.openGap(m.id, `Sources disagree about ${c.capability}: "${c.text}" vs "${opposite[0].text}". Which is current and under what conditions?`, null, m.cycle);
  }

  /**
   * Uncertainty detector / adaptive inference allocation: research the gaps whose answer matters most.
   * Value of information = summed score of the live hypotheses that depend on the gap's capability
   * (unscored ideas count 0.5), divided by attempts so far. Gaps nobody depends on get a small base value.
   */
  private async prioritiseGaps(m: Mission, k: number) {
    const gaps = await this.store.list<any>('gaps', "mission_id=? AND status='open'", [m.id]);
    const alive = await this.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible','testing')");
    const voi = (g: any) => {
      const dep = g.capability ? alive.filter(h => h.required_capabilities.includes(g.capability)) : [];
      return (dep.reduce((s, h) => s + (h.scores.composite ?? 0.5), 0) || 0.1) / (1 + (g.attempts ?? 0));
    };
    const ranked = gaps.map(g => ({ g, v: voi(g) })).sort((a, b) => b.v - a.v);
    if (ranked.length > k) await this.store.decide(m.id, m.cycle, 'chief_scientist', 'prioritised gaps', ranked.slice(0, k).map(x => `${x.g.question} (value ${x.v.toFixed(2)})`).join(' | '));
    return ranked.slice(0, k).map(x => x.g);
  }

  /** Adaptive stopping for questions: after gapMaxAttempts failed attempts a gap is closed as unresolvable. */
  private async failedAttempt(m: Mission, gap: { id: string; question: string; attempts?: number }) {
    const attempts = (gap.attempts ?? 0) + 1;
    if (attempts >= this.S.gapMaxAttempts) {
      await this.store.update('gaps', gap.id, { attempts, status: 'unresolvable', resolved_cycle: m.cycle });
      await this.store.decide(m.id, m.cycle, 'supervisor', 'stopped researching gap', `${gap.question}: ${attempts} attempts without verified evidence`);
    } else await this.store.update('gaps', gap.id, { attempts });
  }

  /** Novelty detector: the conventional answers, generated once per mission and used as a repulsor. */
  private async conventionalSet(m: Mission): Promise<{ title: string; mechanism: string; required_capabilities: string[]; sig: string }[]> {
    const existing = (await this.store.list<any>('artifacts', "mission_id=? AND kind='conventional_set'", [m.id]))[0];
    let items: { title: string; mechanism: string; required_capabilities?: string[] }[];
    if (existing) items = JSON.parse(existing.content);
    else {
      const r = await ask<{ solutions: { title: string; mechanism: string; required_capabilities?: string[] }[] }>(this.sup, 'explorer', m,
        `List the 10 most conventional, obvious solutions that a typical consultant or a search engine would suggest first for this problem. Be honest: these are the baseline the lab must go beyond.
Return {"solutions":[{"title","mechanism","required_capabilities":[]}]}.`, { problem: m.problem });
      items = r.solutions ?? [];
      await this.store.addArtifact({ mission_id: m.id, hypothesis_id: null, kind: 'conventional_set', name: 'conventional-solutions.json', content: JSON.stringify(items, null, 1) });
    }
    return items.map(i => ({ ...i, required_capabilities: i.required_capabilities ?? [], sig: signature({ title: i.title, mechanism: i.mechanism, required_capabilities: i.required_capabilities ?? [] }) }));
  }

  async verifyClaimAtUrl(m: Mission, c: Claim) {
    let doc;
    try { doc = await this.tools.fetchDoc(c.verify_url!); } catch (e) {
      await this.store.decide(m.id, m.cycle, 'protocol_researcher', 'verification fetch failed', `${c.verify_url}: ${(e as Error).message}`);
      return;
    }
    const r = await ask<{ supported: 'yes' | 'no' | 'contradicted'; quote: string; corrected_text?: string; effect?: 'enables' | 'forbids' | 'limits' }>(
      this.sup, 'protocol_researcher', m,
      `Does this document support the claim? Quote the exact sentence that decides it.
Return {"supported":"yes|no|contradicted","quote": string, "corrected_text"?: string, "effect"?: "enables|forbids|limits"}.`,
      { claim: c.text, capability: c.capability, effect: c.effect, document: { url: doc.url, text: doc.text.slice(0, 12000) } });
    const found = !!r.quote && normText(doc.text).includes(normText(r.quote));
    const src = await this.store.addSource({ mission_id: m.id, url: doc.url, title: doc.title, kind: 'doc', content_hash: await sha256(doc.text), excerpt: r.quote?.slice(0, 300) ?? null });
    if (found && r.supported === 'yes') {
      await this.store.update('claims', c.id, { status: 'verified', quote: r.quote, source_ids: [...c.source_ids, src.id], updated_at: now() });
    } else if (found && r.supported === 'contradicted') {
      await this.store.update('claims', c.id, { status: 'refuted', quote: r.quote, source_ids: [...c.source_ids, src.id], updated_at: now() });
      if (r.corrected_text) await this.store.addClaim({ mission_id: m.id, text: r.corrected_text, status: 'verified', capability: c.capability, effect: r.effect ?? c.effect, quote: r.quote, source_ids: [src.id], verify_url: doc.url });
    } else {
      await this.store.decide(m.id, m.cycle, 'protocol_researcher', 'not verified', `${c.text} (${found ? 'source does not support it' : 'quote not found in source'})`);
    }
  }

  private async ideate(m: Mission) {
    const conventional = await this.conventionalSet(m);
    const ctx = { ...(await this.ledgerSummary(m)), conventional: conventional.map(c => c.title) };
    const n = Math.max(1, Math.ceil(this.S.hypothesesPerCycle / 2));
    const fields = sampleDomains(`${m.id}:${m.cycle}`, this.S.crossDomainSamples);
    const shape = `Return {"hypotheses":[{"title","mechanism","required_capabilities":[capability keys],"implementation":[steps],"validation":{"metric","method","successThreshold","environment"},"niche":"<${m.domains.join(' | ')}>","cross_domain":string|null,"new_capabilities":[{"capability","question"}]}]}.
Every hypothesis must list ALL capabilities it depends on, reuse known_capabilities keys when they fit, and declare new keys in new_capabilities with the question that would verify them. Validation must be measurable with a threshold fixed in advance. Do not repeat anything in "rejected". Do not propose anything in "conventional" or a close variant of it: those are the obvious answers the lab must go beyond.`;
    const batches = await Promise.all([
      ask<{ hypotheses: ProposedHypothesis[] }>(this.sup, 'inventor', m, `Propose ${n} unconventional, technically concrete hypotheses.\n${shape}`, ctx, 3000),
      ask<{ hypotheses: ProposedHypothesis[] }>(this.sup, 'cross_domain', m, `Propose ${n} hypotheses, each transplanting a concrete mechanism from one of these unrelated fields: ${fields.join(', ')}. Explain the analogy in the mechanism and name the field in cross_domain.\n${shape}`, ctx, 3000),
    ]);
    const claims = await this.store.claims(m.id);
    const archive = await this.store.hypotheses(m.id);
    const [inv, cross] = batches;
    for (const [agent, batch] of [['inventor', inv], ['cross_domain', cross]] as const) {
      for (const p of batch.hypotheses ?? []) await this.admit(m, p, `${agent}:generate`, [], 0, claims, archive, conventional);
    }
  }

  /** Add a proposed hypothesis unless it duplicates a rejected one without new evidence. */
  private async admit(m: Mission, p: ProposedHypothesis, origin: string, parents: string[], generation: number, claims: Claim[], archive: Hypothesis[], conventional?: { title: string; sig: string }[]) {
    conventional ??= await this.conventionalSet(m);
    const caps = [...new Set((p.required_capabilities ?? []).map(String))];
    const sig = signature({ title: p.title, mechanism: p.mechanism, required_capabilities: caps });
    const dup = duplicateOfRejected(sig, caps, archive, claims);
    if (dup) {
      await this.store.decide(m.id, m.cycle, 'memory', 'suppressed duplicate', `"${p.title}" repeats rejected "${dup.title}" (${dup.status_reason}) with no new evidence`);
      return null;
    }
    for (const nc of p.new_capabilities ?? []) await this.store.openGap(m.id, nc.question, nc.capability, m.cycle);
    const h: Hypothesis = {
      id: uid('hyp'), mission_id: m.id, parent_ids: parents, title: p.title, mechanism: p.mechanism, origin,
      cross_domain: p.cross_domain ?? null, required_capabilities: caps, implementation: p.implementation ?? [],
      validation: p.validation ?? { metric: 'unspecified', method: 'unspecified', successThreshold: 'unspecified', environment: 'unspecified' },
      niche: String(p.niche ?? 'unclassified').toLowerCase().trim(), signature: sig, status: 'proposed', status_reason: null, proof: [],
      scores: {}, generation, visits: 0, value_sum: 0, created_cycle: m.cycle, updated_at: now(),
    };
    const convMatch = conventional.map(c => ({ c, s: similarity(sig, c.sig) })).sort((a, b) => b.s - a.s)[0];
    const convSim = convMatch?.s ?? 0;
    h.scores.novelty = +(1 - Math.max(maxSimilarity(sig, archive), convSim)).toFixed(3);
    if (convSim >= this.S.conventionalThreshold) {
      h.scores.conventional = convMatch.c.title;
      await this.store.decide(m.id, m.cycle, 'explorer', 'flagged conventional', `"${p.title}" is close to the conventional answer "${convMatch.c.title}" (similarity ${convSim.toFixed(2)})`);
    }
    await this.store.addHypothesis(h);
    archive.push(h);
    return h;
  }

  private async feasibility(m: Mission) {
    const claims = await this.store.claims(m.id);
    const sources = await this.store.list<any>('sources', 'mission_id=?', [m.id]);
    for (const h of await this.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible')")) {
      const r = checkFeasibility(h, claims, m, sources);
      const patch: Partial<Hypothesis> = { proof: r.proof, scores: { ...h.scores, evidence: +r.evidence.toFixed(3) } };
      if (r.status !== h.status) { patch.status = r.status; patch.status_reason = r.reason; }
      await this.store.patchHypothesis(h.id, patch);
      for (const cap of r.missing) await this.store.openGap(m.id, `Is "${cap}" possible, and under what documented limits?`, cap, m.cycle);
      if (r.status === 'blocked') await this.store.decide(m.id, m.cycle, 'supervisor', 'blocked hypothesis', `${h.title}: ${r.reason}`);
    }
  }

  /** Multi-agent debate in batches: critique -> rebuttal -> judgement, `debateRounds` times. */
  private async debate(m: Mission) {
    const hyps = (await this.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible')"))
      .filter(h => h.scores.critique === undefined);
    if (!hyps.length) return;
    const claims = (await this.store.claims(m.id)).map(c => ({ id: c.id, status: c.status, capability: c.capability, effect: c.effect, text: c.text }));
    const brief = hyps.map(h => ({ id: h.id, title: h.title, mechanism: h.mechanism, caps: h.required_capabilities, validation: h.validation, status: h.status, missing_evidence: h.status_reason }));
    const transcript: Record<string, { critique: string; severity: string; rebuttal?: string }[]> = {};

    for (let round = 1; round <= Math.max(1, this.S.debateRounds); round++) {
      const crit = await ask<{ critiques: { id: string; argument: string; severity: 'fatal' | 'major' | 'minor'; claim_ids?: string[] }[] }>(
        this.sup, 'devils_advocate', m,
        `Attack every hypothesis. Give its single strongest objection. "fatal" means it cannot work even in principle under the evidence or policy.
Return {"critiques":[{"id","argument","severity":"fatal|major|minor","claim_ids":[]}]}.`,
        { hypotheses: brief, claims, previous_rounds: transcript });
      for (const c of crit.critiques ?? []) {
        if (!hyps.find(h => h.id === c.id)) continue;
        await this.store.addCritique({ hypothesis_id: c.id, agent: 'devils_advocate', round, argument: c.argument, severity: c.severity, claim_ids: c.claim_ids ?? [] });
        (transcript[c.id] ??= []).push({ critique: c.argument, severity: c.severity });
      }
      const reb = await ask<{ rebuttals: { id: string; argument: string }[] }>(this.sup, 'inventor', m,
        `Rebut each critique honestly. If the critique is right, say so and say what would have to change.
Return {"rebuttals":[{"id","argument"}]}.`, { hypotheses: brief, transcript });
      for (const r of reb.rebuttals ?? []) {
        const t = transcript[r.id]; if (!t?.length) continue;
        t[t.length - 1].rebuttal = r.argument;
        await this.store.addCritique({ hypothesis_id: r.id, agent: 'inventor', round, argument: r.argument, severity: 'minor', claim_ids: [] });
      }
    }

    const verdict = await ask<{ verdicts: { id: string; survives: boolean; score: number; reason: string }[] }>(this.sup, 'chief_scientist', m,
      `Judge the debate on evidence only. score is 0..1: how well the hypothesis survived. survives=false only if a fatal objection was not answered.
Return {"verdicts":[{"id","survives","score","reason"}]}.`, { hypotheses: brief, transcript, claims });
    for (const v of verdict.verdicts ?? []) {
      const h = hyps.find(x => x.id === v.id); if (!h) continue;
      const score = Math.max(0, Math.min(1, Number(v.score) || 0));
      const patch: Partial<Hypothesis> = { scores: { ...h.scores, critique: score } };
      if (!v.survives) { patch.status = 'rejected'; patch.status_reason = `lost debate: ${v.reason}`; }
      await this.store.patchHypothesis(h.id, patch);
      await this.store.decide(m.id, m.cycle, 'chief_scientist', v.survives ? 'survived debate' : 'rejected in debate', `${h.title}: ${v.reason}`);
    }
  }

  /**
   * Patent prior-art check for the strongest live ideas: closest granted patents are attached to the idea,
   * their text is stored as sources, and a close match lowers novelty. Skipped (and recorded) without a key.
   */
  private async priorArt(m: Mission) {
    const top = (await this.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible','testing')"))
      .filter(h => h.scores.prior_art === undefined)
      .sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0)).slice(0, 3);
    if (!top.length) return;
    if (!this.tools.searchPatents) {
      await this.store.decide(m.id, m.cycle, 'explorer', 'patent check unavailable', 'no patent API key configured (PATENTSVIEW_API_KEY); prior art not checked');
      return;
    }
    // Patent databases are searched in English. Ideas written in Arabic (or any non-English text) get
    // English search terms from one model call; English ideas use their own keywords directly.
    let english: Record<string, string> = {};
    const needs = top.filter(h => /[^\x00-\x7F]/.test(`${h.title} ${h.mechanism}`));
    if (needs.length) {
      const r = await ask<{ queries: { id: string; query: string }[] }>(this.sup, 'explorer', m,
        `Write one English patent search query (6-12 technical keywords, no boolean operators) for each idea, naming its core mechanism so prior art can be found.
Return {"queries":[{"id","query"}]}.`, { ideas: needs.map(h => ({ id: h.id, title: h.title, mechanism: h.mechanism })) }, 600);
      english = Object.fromEntries((r.queries ?? []).filter(q => q?.id && q.query).map(q => [q.id, String(q.query)]));
    }
    for (const h of top) {
      const query = english[h.id] ?? [...tokens(`${h.title} ${h.mechanism}`)].filter(t => /^[\x00-\x7F]+$/.test(t)).slice(0, 12).join(' ');
      if (!query) continue;
      let hits: Awaited<ReturnType<NonNullable<ResearchTools['searchPatents']>>> = [];
      try { hits = await this.tools.searchPatents(query, 5); } catch (e) {
        await this.store.decide(m.id, m.cycle, 'explorer', 'patent search failed', (e as Error).message); return;
      }
      const sig = h.signature;
      const art = hits.map(p => ({ id: String(p.meta?.id ?? p.url), title: p.title, url: p.url, date: p.meta?.date as string | undefined,
        similarity: +similarity(sig, signature({ title: p.title, mechanism: p.summary, required_capabilities: [] })).toFixed(3) }))
        .sort((a, b) => b.similarity - a.similarity).slice(0, 3);
      for (const p of hits.slice(0, 3)) await this.store.addSource({ mission_id: m.id, url: p.url, title: p.title, kind: 'patent', content_hash: null, excerpt: p.summary.slice(0, 300), quality: 0.8 });
      const closest = art[0]?.similarity ?? 0;
      const novelty = Math.min(h.scores.novelty ?? 1, +(1 - closest).toFixed(3));
      await this.store.patchHypothesis(h.id, { scores: { ...h.scores, prior_art: art, novelty } });
      await this.store.decide(m.id, m.cycle, 'explorer', 'patent check', `${h.title}: ${art.length ? `closest ${art[0].id} "${art[0].title}" (similarity ${closest})` : 'no similar granted US patents found'}`);
    }
  }

  private async score(m: Mission) {
    await this.priorArt(m);
    const hyps = await this.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible')");
    const unscored = hyps.filter(h => h.scores.feasibility === undefined);
    if (unscored.length) {
      const r = await ask<{ ratings: { id: string; feasibility: number; impact: number; cost: number; rationale: string }[] }>(this.sup, 'economist', m,
        `Rate each hypothesis 1-5 for feasibility, impact and cost (1=cheap). One-sentence rationale each. Use evidence status, not optimism.
Return {"ratings":[{"id","feasibility","impact","cost","rationale"}]}.`,
        { hypotheses: unscored.map(h => ({ id: h.id, title: h.title, mechanism: h.mechanism, implementation: h.implementation, evidence: h.scores.evidence, status: h.status })) });
      for (const x of r.ratings ?? []) {
        const h = unscored.find(u => u.id === x.id); if (!h) continue;
        const clamp = (v: number) => Math.max(1, Math.min(5, Math.round(Number(v) || 3)));
        h.scores = { ...h.scores, feasibility: clamp(x.feasibility), impact: clamp(x.impact), cost: clamp(x.cost), rationale: x.rationale };
      }
    }
    const all = await this.store.hypotheses(m.id);
    for (const h of hyps) {
      const s = { ...(unscored.find(u => u.id === h.id)?.scores ?? h.scores) };
      s.composite = composite(s);
      await this.store.patchHypothesis(h.id, { scores: s });
      // Debate + scoring is one simulated rollout: backprop the composite as reward.
      if (h.visits === 0) for (const [id, p] of backprop(h.id, s.composite, all)) await this.store.patchHypothesis(id, p);
    }
  }

  private async evolve(m: Mission) {
    const all = await this.store.hypotheses(m.id);
    const frontier = all.filter(h => ['unverified', 'feasible', 'proposed'].includes(h.status));
    const pick = uctSelect(frontier, this.S.uctC, this.S.noveltyBonus);
    const elite = elites(all);
    if (!pick) return;
    const critiques = await this.store.critiques(pick.id);
    const mate = elite.find(e => e.niche !== pick.niche && e.id !== pick.id) ?? null;
    const shape = `Return {"children":[{"title","mechanism","required_capabilities","implementation","validation":{"metric","method","successThreshold","environment"},"niche","cross_domain","new_capabilities":[]}],"operator":"mutation|crossover"}`;
    const r = await ask<{ children: ProposedHypothesis[] }>(this.sup, 'evolution', m,
      mate
        ? `Produce 2 children: one MUTATION of A that fixes its critiques, and one CROSSOVER of A and B combining their strongest parts.\n${shape}`
        : `Produce 1 MUTATION of A that fixes its critiques.\n${shape}`,
      { A: pick, critiques_of_A: critiques.map(c => ({ agent: c.agent, argument: c.argument, severity: c.severity })), B: mate });
    const claims = await this.store.claims(m.id);
    for (const [i, c] of (r.children ?? []).entries()) {
      const isCross = i === 1 && mate;
      await this.admit(m, c, `evolution:${isCross ? 'crossover' : 'mutation'}`, isCross ? [pick.id, mate!.id] : [pick.id],
        Math.max(pick.generation, mate?.generation ?? 0) + 1, claims, all);
    }
    await this.store.decide(m.id, m.cycle, 'evolution', 'evolved', `selected "${pick.title}" by UCT${mate ? `, crossed with "${mate.title}"` : ''}`);
  }

  private async planExperiments(m: Mission) {
    // A registered real-data benchmark beats any desk study or simulation: measure first.
    if (await benchmarkFor(this.store, m)) {
      try { await planCompute(this, m, 1); } catch (e) { if (e instanceof BudgetExceeded || e instanceof ResourcesExhausted) throw e; await this.store.decide(m.id, m.cycle, 'experimenter', 'compute planning failed', (e as Error).message); }
    }
    const existing = new Set((await this.store.experiments(m.id)).map(e => e.hypothesis_id));
    const candidates = (await this.store.hypotheses(m.id, "status IN ('feasible','unverified')"))
      .filter(h => !existing.has(h.id))
      .sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0))
      .slice(0, this.opts.maxExperimentsPerCycle ?? 2);
    for (const h of candidates) {
      const plan = await ask<{ kind: ExperimentKind; plan: string; metric: string; success_threshold: string; environment: string; control: string; prototype_code?: string; lab_spec?: ExperimentSpec }>(
        this.sup, 'experimenter', m,
        `Design the cheapest controlled experiment that could falsify this hypothesis. kind: desk (documentation check), simulation, prototype (code in a sandbox), or live (real platform, consenting test accounts only).
Fix the success threshold now. Prefer the cheapest method that can decide: desk, then the virtual lab, then a prototype, then live.
For a simulation, use the virtual lab if one of its models fits: return lab_spec (shape and models in "lab"). Lab experiments are virtual (synthetic people and platform models built from official documentation), need no approval, and their results are never real-world evidence. Use at least two arms with treatment and control, a pre-registered minEffect, and only opted-in, consented audiences: never plan fake accounts, unsolicited messages or limit bypasses.
If no lab model fits and kind is prototype or simulation, include prototype_code instead: a self-contained Node.js (ES module) script with no secrets and no network access to third-party platforms, which runs in under 60 seconds and prints, as its LAST stdout line, JSON {"passed": boolean, "metric_value": number, "result": string}.
Return {"kind","plan","metric","success_threshold","environment","control","lab_spec"?,"prototype_code"?}.`,
        { hypothesis: h, lab: labCatalogue() }, 3000);
      let kind: ExperimentKind = (['desk', 'simulation', 'prototype', 'live'] as ExperimentKind[]).includes(plan.kind) ? plan.kind : 'live';
      const labSpec = plan.lab_spec && typeof plan.lab_spec === 'object' ? { ...plan.lab_spec, seed: plan.lab_spec.seed ?? hashSeed(h.id), mission_id: m.id, project_id: m.project_id ?? undefined } : null;
      const labErr = labSpec ? validateSpec(labSpec) : 'none';
      if (labSpec && !labErr) {
        // Virtual lab experiment: queued for the runner, no approval needed (nothing leaves the simulation).
        const ex = await this.store.addExperiment({
          hypothesis_id: h.id, mission_id: m.id, kind: 'simulation', plan: `${plan.plan}\nControl: ${plan.control ?? labSpec.hypothesis.control}\nVirtual lab: ${labSpec.model}${labSpec.platform ? ' on ' + labSpec.platform : ''}`,
          metric: labSpec.hypothesis.metric, success_threshold: `${labSpec.hypothesis.treatment} ${labSpec.hypothesis.direction} than ${labSpec.hypothesis.control} by >= ${labSpec.hypothesis.minEffect ?? 0}${labSpec.hypothesis.relative ? ' (relative)' : ''}, robust to parameter ranges`,
          environment: 'virtual lab (simulation)', status: 'ready', approval_id: null, result: null, metric_value: null,
        });
        const q = await enqueueLab(this.store, labSpec, { mission_id: m.id, project_id: m.project_id ?? null, experiment_id: ex.id });
        await this.store.decide(m.id, m.cycle, 'experimenter', 'queued virtual experiment', `${labSpec.model} for "${h.title}"${q.reused ? ' (identical spec already ran; result reused)' : ''}`);
        if (q.reused && q.run.report) await this.store.emit(m.id, 'experiment.result', { experiment_id: ex.id, passed: q.run.report.verdict === 'supported', metric_value: q.run.report.comparison.diff, result: `${q.run.report.verdict}: ${q.run.report.verdict_reason}`, source_url: `lab:${q.run.id}`, simulated: true });
        await this.store.patchHypothesis(h.id, { status: 'testing' });
        continue;
      }
      if (labSpec && labErr) await this.store.decide(m.id, m.cycle, 'experimenter', 'lab spec refused', labErr);
      if ((kind === 'simulation' || kind === 'prototype') && !plan.prototype_code) {
        // Program synthesis: the Engineer writes the executable test from the Experimenter's design.
        const code = await ask<{ prototype_code: string }>(this.sup, 'engineer', m,
          `Write the program for this experiment: a self-contained Node.js (ES module) script, no dependencies, no secrets, no network access to third-party platforms, under 60 seconds, deterministic (seeded randomness). Its LAST stdout line must be JSON {"passed": boolean, "metric_value": number, "result": string}, with passed decided by the pre-registered threshold.
Return {"prototype_code": string}.`, { hypothesis: { title: h.title, mechanism: h.mechanism }, experiment: plan }, 3500);
        plan.prototype_code = code.prototype_code;
      }
      if (kind === 'simulation' && plan.prototype_code) kind = 'prototype';   // code gets the same gate and runner
      const gated = m.policy.gatedExperimentKinds.includes(kind);
      const ex = await this.store.addExperiment({
        hypothesis_id: h.id, mission_id: m.id, kind, plan: `${plan.plan}\nControl: ${plan.control ?? 'none stated'}`,
        metric: plan.metric, success_threshold: plan.success_threshold, environment: plan.environment,
        status: gated ? 'awaiting_approval' : 'ready', approval_id: null, result: null, metric_value: null,
      });
      if (plan.prototype_code) await this.store.addArtifact({ mission_id: m.id, hypothesis_id: h.id, kind: 'prototype', name: `${ex.id}.txt`, content: plan.prototype_code });
      if (gated) {
        const ap = await this.store.requestApproval({ mission_id: m.id, kind: 'experiment', target_id: ex.id, summary: `${kind} experiment for "${h.title}": ${plan.plan.slice(0, 300)}` });
        await this.store.update('experiments', ex.id, { approval_id: ap.id });
      }
      await this.store.patchHypothesis(h.id, { status: 'testing' });
    }
  }

  private async consolidate(m: Mission) {
    const ctx = await this.ledgerSummary(m);
    const decisions = await this.store.list<any>('decisions', 'mission_id=? AND cycle=?', [m.id, m.cycle]);
    const r = await ask<{ summary: string; next_questions: { question: string; capability?: string | null }[] }>(this.sup, 'memory', m,
      `Write the durable record of this cycle: what was learned (cite claim ids), what failed and why, and up to 3 next research questions.
Return {"summary": string, "next_questions":[{"question","capability"}]}.`,
      { ...ctx, decisions: decisions.map(d => `${d.agent}: ${d.action} - ${d.rationale}`) });
    const progress = await this.cycleProgress(m);
    await this.store.addHistory(m.id, m.cycle, r.summary ?? '', (r.next_questions ?? []).map(q => q.question), progress);
    await this.pruneLineages(m);
    await this.crossProject(m);
    for (const q of r.next_questions ?? []) await this.store.openGap(m.id, q.question, q.capability ?? null, m.cycle);

    const report = infeasibilityReport(await this.store.hypotheses(m.id));
    if (report.infeasible) {
      await this.store.addArtifact({ mission_id: m.id, hypothesis_id: null, kind: 'infeasibility_report', name: `cycle-${m.cycle}-infeasibility.json`, content: JSON.stringify(report, null, 2) });
      await this.store.decide(m.id, m.cycle, 'chief_scientist', 'no open hypotheses', 'every hypothesis is blocked or rejected; see infeasibility report');
    }
    await this.notifySignificant(m, report.infeasible);
    await this.reviewMethods(m);

    if (await this.stalled(m)) return;
    // Event-driven: schedule another cycle only if something is left to work on.
    const hasWork = (await this.store.openGaps(m.id)).length > 0 || report.openCount > 0;
    if (hasWork) await this.store.emit(m.id, 'cycle.start', {}, this.opts.cycleIntervalMs ?? 24 * 3600_000);
  }

  /** Measurable progress this cycle; ideas generated deliberately does not count. */
  private async cycleProgress(m: Mission) {
    const since = (await this.store.list<any>('decisions', 'mission_id=? AND cycle=?', [m.id, m.cycle], 'rowid LIMIT 1'))[0]?.created_at ?? now();
    const claims = await this.store.claims(m.id);
    const hyps = await this.store.hypotheses(m.id);
    const prev = (await this.store.list<any>('history', 'mission_id=?', [m.id], 'cycle DESC LIMIT 1'))[0];
    const best = Math.max(0, ...hyps.filter(h => !['blocked', 'rejected', 'failed'].includes(h.status)).map(h => h.scores.composite ?? 0));
    const newVerified = claims.filter(c => (c.status === 'verified' || c.status === 'refuted') && c.updated_at >= since).length;
    const validated = hyps.filter(h => h.status === 'validated' && h.updated_at >= since).length;
    const prevBest = Number(prev?.progress?.best_composite ?? 0);
    const improved = best > prevBest + 0.01;
    return { new_verified: newVerified, validated, best_composite: +best.toFixed(4), improved, made_progress: newVerified > 0 || validated > 0 || improved };
  }

  /** Adaptive stopping for missions: pause after `stallCycles` consecutive cycles without progress. */
  private async stalled(m: Mission): Promise<boolean> {
    const hist = await this.store.list<any>('history', 'mission_id=?', [m.id], `cycle DESC LIMIT ${this.S.stallCycles}`);
    if (hist.length < this.S.stallCycles || hist.some(h => h.progress?.made_progress !== false)) return false;
    await this.store.update('missions', m.id, { status: 'paused', updated_at: now() });
    const msg = `${this.S.stallCycles} cycles in a row without new verified evidence, validated hypotheses or score improvement. Paused to stop spending; resume after adding evidence, a project, or a new angle.`;
    await this.store.decide(m.id, m.cycle, 'supervisor', 'adaptive stop', msg);
    await this.notifier.notify(`${m.title}: ${missionLanguage(m) === 'ar'
      ? `${this.S.stallCycles} دورات متتالية دون أدلة موثقة جديدة أو فرضيات مثبتة أو تحسن في التقييم. أُوقفت المهمة مؤقتًا لوقف الإنفاق؛ استأنفها بعد إضافة أدلة أو مشروع أو زاوية جديدة.`
      : msg}`);
    return true;
  }

  /** Adaptive stopping for lineages: prune branches evaluated many times that keep scoring low. */
  private async pruneLineages(m: Mission) {
    for (const h of await this.store.hypotheses(m.id, "status IN ('proposed','unverified','feasible')")) {
      if (h.visits >= this.S.pruneVisits && h.value_sum / h.visits < this.S.pruneValue) {
        await this.store.patchHypothesis(h.id, { status: 'rejected', status_reason: `stopped: mean value ${(h.value_sum / h.visits).toFixed(2)} after ${h.visits} evaluations` });
        await this.store.decide(m.id, m.cycle, 'supervisor', 'pruned lineage', h.title);
      }
    }
  }

  /** Tell the owner about verified results only: new verified claims, passed experiments, infeasibility proofs. */
  private async notifySignificant(m: Mission, infeasible: boolean) {
    const sinceIso = (await this.store.list<any>('decisions', 'mission_id=? AND cycle=?', [m.id, m.cycle], 'rowid LIMIT 1'))[0]?.created_at ?? now();
    const claims = (await this.store.claims(m.id)).filter(c => c.status === 'verified' && c.updated_at >= sinceIso && c.quote);
    const passed = (await this.store.experiments(m.id)).filter(e => e.status === 'passed' && e.kind !== 'simulation' && e.updated_at >= sinceIso);
    if (!claims.length && !passed.length && !infeasible) return;
    const ar = missionLanguage(m) === 'ar';
    const lines = [`${m.title} · ${ar ? 'الدورة' : 'cycle'} ${m.cycle}`];
    for (const c of claims.slice(0, 5)) lines.push(`${ar ? 'موثّق' : 'Verified'}: ${c.text}`);
    for (const e of passed) lines.push(ar ? `نجحت تجربة: ${e.metric} = ${e.metric_value} (العتبة ${e.success_threshold})` : `Experiment passed: ${e.metric} = ${e.metric_value} (threshold ${e.success_threshold})`);
    if (infeasible) lines.push(ar ? 'كل الفرضيات الحالية محجوبة أو مرفوضة؛ حُفظ تقرير عدم جدوى مع الأدلة.' : 'Every current hypothesis is blocked or rejected; an infeasibility report with evidence was saved.');
    await this.notifier.notify(lines.join('\n'));
    await this.store.decide(m.id, m.cycle, 'supervisor', 'notified owner', `${claims.length} verified claims, ${passed.length} passed experiments`);
  }

  /**
   * Self-improvement: periodically the Supervisor proposes one change to an agent's method.
   * A human approves it, it runs on trial, and it is adopted only if outcome metrics did not get worse.
   */
  private async reviewMethods(m: Mission) {
    const trialCycles = this.opts.trialCycles ?? 3;
    for (const ch of await this.store.methodChanges(m.id, 'trial')) {
      if (ch.trial_from_cycle === null || m.cycle - ch.trial_from_cycle + 1 < trialCycles) continue;
      const during = await this.store.metrics(m.id, ch.trial_from_cycle);
      const base = ch.baseline!;
      const better = during.discoveries_per_10_calls >= base.discoveries_per_10_calls && during.usd <= Math.max(base.usd, m.policy.budget.usdPerDay * trialCycles);
      const outcome = `discoveries/10 calls ${base.discoveries_per_10_calls} -> ${during.discoveries_per_10_calls}; passed experiments ${during.experiments_passed}; usd ${during.usd.toFixed(4)}`;
      await this.store.update('method_changes', ch.id, { status: better ? 'adopted' : 'reverted', outcome });
      await this.store.decide(m.id, m.cycle, 'supervisor', better ? 'adopted method change' : 'reverted method change', `${ch.role}: ${outcome}`);
    }
    const every = this.opts.methodReviewEvery ?? 3;
    if (m.cycle % every !== 0) return;
    if ((await this.store.methodChanges(m.id, 'pending')).length || (await this.store.methodChanges(m.id, 'trial')).length) return;
    const history = await this.store.methodChanges(m.id);
    const r = await ask<{ role: Role; content: string; rationale: string } | { none: true }>(this.sup, 'supervisor', m,
      `Review how the lab is working. Using the metrics and recent decisions, propose ONE concrete change to one agent's instructions that should raise verified discoveries per model call, or {"none": true}. Do not repeat reverted or denied changes.
Return {"role": <agent role>, "content": <one instruction sentence to add>, "rationale": string}.`,
      { metrics: await this.store.metrics(m.id), recent_decisions: (await this.store.list<any>('decisions', 'mission_id=?', [m.id], 'created_at DESC, rowid DESC LIMIT 40')).map(d => `${d.agent}: ${d.action} - ${d.rationale}`), previous_changes: history.map(h => ({ role: h.role, content: h.content, status: h.status, outcome: h.outcome })) });
    if ('none' in r || !r.content) return;
    const ch: MethodChange = { id: uid('mch'), mission_id: m.id, role: r.role, content: r.content, rationale: r.rationale, status: 'pending', baseline: null, trial_from_cycle: null, outcome: null, created_at: now() };
    // Tiered autonomy: a short instruction that stays clear of policy, evidence and security wording starts
    // its trial directly (and is reverted automatically if metrics drop); anything else waits for the owner.
    const c = classify({ kind: 'method', title: `${r.role} method`, change: { role: r.role, content: r.content } });
    const auto = c.risk === 'low' && (await new Evolution(this.store).autonomy()).method === 'auto';
    if (auto) {
      Object.assign(ch, { status: 'trial', baseline: await this.store.metrics(m.id), trial_from_cycle: m.cycle + 1 });
      await this.store.insert('method_changes', ch as any);
      await this.store.decide(m.id, m.cycle, 'supervisor', 'method change on trial (autonomous)', `${r.role}: ${r.content} (${c.reason})`);
      await this.store.insert('audit', { id: uid('aud'), actor: 'evolution', action: 'method trial started', target: ch.id, detail: { role: r.role, content: r.content }, created_at: now() });
      return;
    }
    await this.store.insert('method_changes', ch as any);
    await this.store.requestApproval({ mission_id: m.id, kind: 'method_change', target_id: ch.id, summary: `Change ${r.role}: "${r.content}" — ${r.rationale} (${c.reason})` });
  }

  // ------------------------------------------------------------------ human-in-the-loop

  private async approvalDecided(m: Mission, p: { approval_id: string; approved: boolean; note?: string }) {
    const ap = await this.store.get<any>('approvals', p.approval_id); if (!ap) return;
    await this.store.update('approvals', ap.id, { status: p.approved ? 'approved' : 'denied', decided_at: now(), note: p.note ?? null });
    if (ap.kind === 'experiment') await this.store.update('experiments', ap.target_id, { status: p.approved ? 'ready' : 'cancelled', updated_at: now() });
    if (ap.kind === 'strategy_change') {
      if (p.approved) await this.store.activateStrategy(ap.target_id);
      else await this.store.update('strategies', ap.target_id, { status: 'rejected' });
    }
    if (ap.kind === 'method_change') {
      await this.store.update('method_changes', ap.target_id, p.approved
        ? { status: 'trial', baseline: await this.store.metrics(m.id), trial_from_cycle: m.cycle + 1 }
        : { status: 'denied' });
    }
    await this.store.decide(m.id, m.cycle, 'human', p.approved ? 'approved' : 'denied', ap.summary);
  }

  /** Results come from a human, a CI run or a sandbox. They are recorded as experiment evidence. */
  private async experimentResult(m: Mission, p: { experiment_id: string; passed: boolean; metric_value?: number; result: string; source_url?: string; simulated?: boolean }) {
    const ex = await this.store.get<Experiment>('experiments', p.experiment_id); if (!ex) return;
    if (ex.status === 'awaiting_approval' || ex.status === 'cancelled') throw new Error(`experiment ${ex.id} is ${ex.status}; result refused`);
    if (ex.kind === 'simulation' || p.simulated) return this.simulationResult(m, ex, p);
    await this.store.update('experiments', ex.id, { status: p.passed ? 'passed' : 'failed', result: p.result, metric_value: p.metric_value ?? null, updated_at: now() });
    const h = await this.store.get<Hypothesis>('hypotheses', ex.hypothesis_id); if (!h) return;
    await this.store.patchHypothesis(h.id, { status: p.passed ? 'validated' : 'failed', status_reason: `${ex.metric}: ${p.metric_value ?? 'n/a'} vs ${ex.success_threshold} — ${p.result}` });
    const src = await this.store.addSource({ mission_id: m.id, url: p.source_url ?? `experiment:${ex.id}`, title: `Experiment ${ex.id}`, kind: 'experiment', content_hash: null, excerpt: p.result.slice(0, 300) });
    await this.store.addClaim({ mission_id: m.id, text: `Experiment on "${h.title}" ${p.passed ? 'passed' : 'failed'}: ${p.result}`, status: 'measured', capability: null, effect: null, quote: null, source_ids: [src.id], verify_url: null });
    for (const [id, patch] of backprop(h.id, p.passed ? 1 : 0, await this.store.hypotheses(m.id))) await this.store.patchHypothesis(id, patch);
    // New evidence is a reason to think again.
    await this.store.emit(m.id, 'cycle.start');
  }

  /** Virtual lab results guide the search but are never verified evidence: the claim is a hypothesis, the
   *  hypothesis stays under test until a real observation confirms it, and the owner is not told it "passed". */
  private async simulationResult(m: Mission, ex: Experiment, p: { passed: boolean; metric_value?: number; result: string; source_url?: string }) {
    const verdict = p.result.split(':')[0];
    await this.store.update('experiments', ex.id, { status: p.passed ? 'passed' : 'failed', result: `SIMULATED: ${p.result}`, metric_value: p.metric_value ?? null, updated_at: now() });
    const h = await this.store.get<Hypothesis>('hypotheses', ex.hypothesis_id); if (!h) return;
    const ar = missionLanguage(m) === 'ar';
    await this.store.patchHypothesis(h.id, verdict === 'rejected'
      ? { status: 'rejected', status_reason: `${ar ? 'رُفضت في المحاكاة (افتراضية، ليست دليلاً واقعياً)' : 'Rejected in simulation (virtual, not real-world evidence)'}: ${p.result}` }
      : { status: 'testing', status_reason: `${ar ? 'نتيجة المحاكاة (تحتاج تحققاً واقعياً)' : 'Simulation result (needs real-world validation)'}: ${p.result}` });
    const src = await this.store.addSource({ mission_id: m.id, url: p.source_url ?? `lab:${ex.id}`, title: `Simulation ${ex.id}`, kind: 'experiment', content_hash: null, excerpt: p.result.slice(0, 300) });
    await this.store.addClaim({ mission_id: m.id, text: `${ar ? 'محاكاة' : 'Simulation'} (${verdict}) "${h.title}": ${p.result}`, status: 'hypothesis', capability: null, effect: null, quote: null, source_ids: [src.id], verify_url: null });
    const reward = verdict === 'supported' ? 0.6 : verdict === 'rejected' ? 0.15 : 0.4;   // a weaker signal than a real experiment
    for (const [id, patch] of backprop(h.id, reward, await this.store.hypotheses(m.id))) await this.store.patchHypothesis(id, patch);
    await this.store.emit(m.id, 'cycle.start');
  }
}
