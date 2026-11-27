// The research loop as an event-driven state machine. Each stage is one event; the scheduler
// processes pending events only, so an idle mission costs nothing.
//
//  cycle.start -> analyze -> research -> ideate -> feasibility -> debate -> score -> evolve
//              -> plan_experiments -> consolidate -> (next cycle.start, only if there is work)
import { ask } from '../agents/roles.js';
import type { Store } from '../store/store.js';
import type { ResearchTools } from '../tools/research.js';
import type {
  Claim, EngineEvent, EventType, Experiment, ExperimentKind, Hypothesis, Mission, Validation,
} from '../types.js';
import { normText, now, sha256, uid } from '../util.js';
import { checkFeasibility, infeasibilityReport } from './feasibility.js';
import { backprop, composite, duplicateOfRejected, elites, maxSimilarity, signature, uctSelect } from './search.js';
import { BudgetExceeded, type Role, type Supervisor } from './supervisor.js';
import { silent, type Notifier } from '../tools/notify.js';
import type { MethodChange } from '../types.js';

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
}

interface ProposedHypothesis {
  title: string; mechanism: string; required_capabilities: string[]; implementation: string[];
  validation: Validation; niche: string; cross_domain?: string | null; new_capabilities?: { capability: string; question: string }[];
}

export class Engine {
  private log: (m: string) => void;
  private notifier: Notifier;
  constructor(
    readonly store: Store,
    readonly sup: Supervisor,
    readonly tools: ResearchTools,
    readonly opts: EngineOptions = {},
  ) { this.log = opts.log ?? (() => {}); this.notifier = opts.notifier ?? silent; }

  async startCycle(missionId: string) { return this.store.emit(missionId, 'cycle.start'); }

  /** Process up to `limit` pending events. Called by the cron trigger and by tests. */
  async tick(limit = 20): Promise<number> {
    if ((await this.store.getSystem('emergency_stop')) === 'on') { this.log('emergency stop is on; nothing runs'); return 0; }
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
        if (e instanceof BudgetExceeded) {
          // Budget stops are not failures: park the event until tomorrow and record why.
          await this.store.update('events', ev.id, { status: 'deferred', error: msg });
          await this.store.decide(mission.id, mission.cycle, 'supervisor', `deferred ${ev.type}`, msg);
          await this.store.emit(mission.id, ev.type, ev.payload, 24 * 3600_000);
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

  /** Read-only inspection of the owner's existing projects, once per repo, recorded as evidence. */
  private async inspectProjects(m: Mission) {
    const sources = await this.store.list<any>('sources', "mission_id=? AND kind='repo'", [m.id]);
    for (const p of m.projects ?? []) {
      if (sources.some(s => s.title === p.repo)) continue;
      let doc;
      try { doc = await this.tools.inspectRepo(p.repo); } catch (e) {
        await this.store.decide(m.id, m.cycle, 'explorer', 'project not reachable', `${p.repo}: ${(e as Error).message}`);
        continue;
      }
      const src = await this.store.addSource({ mission_id: m.id, url: doc.url, title: p.repo, kind: 'repo', content_hash: await sha256(doc.text), excerpt: doc.text.slice(0, 300) });
      await this.store.addArtifact({ mission_id: m.id, hypothesis_id: null, kind: 'project_inspection', name: p.repo, content: doc.text.slice(0, 20000) });
      const r = await ask<{ claims: { text: string; capability: string; effect: 'enables' | 'forbids' | 'limits'; quote: string }[] }>(this.sup, 'protocol_researcher', m,
        `This is the owner's existing project "${p.name}". List what it can and cannot do that matters for the mission, as atomic claims with capability keys "project.${p.name.toLowerCase().replace(/\W+/g, '_')}.<thing>" and a verbatim quote from the material.
Return {"claims":[{"text","capability","effect","quote"}]}.`, { notes: p.notes ?? null, material: doc.text.slice(0, 14000) }, 2000);
      for (const c of r.claims ?? []) {
        const ok = !!c.quote && normText(doc.text).includes(normText(c.quote));
        await this.store.addClaim({ mission_id: m.id, text: c.text, status: ok ? 'verified' : 'assumption', capability: c.capability, effect: c.effect, quote: c.quote ?? null, source_ids: [src.id], verify_url: null });
      }
      await this.store.decide(m.id, m.cycle, 'explorer', 'inspected project', `${p.repo}: ${(r.claims ?? []).length} capability claims`);
    }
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
  }

  /**
   * Research: verify claims against real sources. A claim is only marked verified if its quote is found
   * verbatim (after whitespace/case normalisation) in text the engine fetched itself.
   */
  private async research(m: Mission) {
    const claims = await this.store.claims(m.id);
    const gaps = (await this.store.openGaps(m.id)).slice(0, this.opts.maxGapsPerCycle ?? 3);

    // 1. Desk verification of unverified claims that name a URL (seeded or previously found).
    const toVerify = claims.filter(c => c.status === 'assumption' && c.verify_url).slice(0, 4);
    for (const c of toVerify) await this.verifyClaimAtUrl(m, c);

    // 2. Gap-directed research.
    for (const gap of gaps) {
      const plan = await ask<{ urls: string[]; paper_queries: string[]; repo_queries: string[] }>(this.sup, 'protocol_researcher', m,
        `Plan research for this gap. Prefer official documentation URLs on these domains: ${m.policy.fetchAllowlist.join(', ')}.
Return {"urls": [<=3 urls], "paper_queries": [<=2], "repo_queries": [<=2]}.`, { gap });
      const docs: { url: string; title: string; text: string; kind: 'doc' | 'paper' | 'repo' }[] = [];
      for (const url of (plan.urls ?? []).slice(0, 3)) {
        try { const d = await this.tools.fetchDoc(url); docs.push({ ...d, kind: 'doc' }); } catch (e) { this.log(`fetch failed ${url}: ${(e as Error).message}`); }
      }
      for (const q of (plan.paper_queries ?? []).slice(0, 2)) {
        try { for (const h of await this.tools.searchPapers(q, 3)) docs.push({ url: h.url, title: h.title, text: h.summary, kind: 'paper' }); } catch {}
      }
      for (const q of (plan.repo_queries ?? []).slice(0, 2)) {
        try { for (const h of await this.tools.searchRepos(q, 3)) docs.push({ url: h.url, title: h.title, text: `${h.summary} ${JSON.stringify(h.meta)}`, kind: 'repo' }); } catch {}
      }
      if (!docs.length) { await this.store.decide(m.id, m.cycle, 'protocol_researcher', 'gap unresearched', `no sources reachable for: ${gap.question}`); continue; }

      const extracted = await ask<{ claims: { text: string; capability: string; effect: 'enables' | 'forbids' | 'limits'; quote: string; url: string }[] }>(
        this.sup, 'protocol_researcher', m,
        `Extract atomic claims that answer the gap. Each claim needs a verbatim quote (<= 300 chars) copied exactly from one document, and that document's url.
Return {"claims": [{"text","capability","effect":"enables|forbids|limits","quote","url"}]}. Return an empty list if the documents do not answer the gap.`,
        { gap, documents: docs.map(d => ({ url: d.url, title: d.title, text: d.text.slice(0, 6000) })) }, 2500);

      let resolved = false;
      for (const c of extracted.claims ?? []) {
        const doc = docs.find(d => d.url === c.url);
        const ok = !!doc && !!c.quote && normText(doc.text).includes(normText(c.quote));
        const src = doc ? await this.store.addSource({ mission_id: m.id, url: doc.url, title: doc.title, kind: doc.kind, content_hash: await sha256(doc.text), excerpt: c.quote?.slice(0, 300) ?? null }) : null;
        await this.store.addClaim({
          mission_id: m.id, text: c.text, status: ok ? 'verified' : 'assumption', capability: c.capability ?? gap.capability,
          effect: c.effect, quote: c.quote ?? null, source_ids: src ? [src.id] : [], verify_url: c.url ?? null,
        });
        if (!ok) await this.store.decide(m.id, m.cycle, 'protocol_researcher', 'quote not found', `claim kept as assumption: ${c.text}`);
        if (ok && (c.capability ?? gap.capability) === gap.capability) resolved = true;
      }
      if (resolved) await this.store.update('gaps', gap.id, { status: 'resolved', resolved_cycle: m.cycle });
    }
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
    const ctx = await this.ledgerSummary(m);
    const n = Math.max(1, Math.ceil(m.policy.hypothesesPerCycle / 2));
    const shape = `Return {"hypotheses":[{"title","mechanism","required_capabilities":[capability keys],"implementation":[steps],"validation":{"metric","method","successThreshold","environment"},"niche":"<${m.domains.join(' | ')}>","cross_domain":string|null,"new_capabilities":[{"capability","question"}]}]}.
Every hypothesis must list ALL capabilities it depends on, reuse known_capabilities keys when they fit, and declare new keys in new_capabilities with the question that would verify them. Validation must be measurable with a threshold fixed in advance. Do not repeat anything in "rejected".`;
    const batches = await Promise.all([
      ask<{ hypotheses: ProposedHypothesis[] }>(this.sup, 'inventor', m, `Propose ${n} unconventional, technically concrete hypotheses.\n${shape}`, ctx, 3000),
      ask<{ hypotheses: ProposedHypothesis[] }>(this.sup, 'cross_domain', m, `Propose ${n} hypotheses that transplant a mechanism from an unrelated field; name the field in cross_domain.\n${shape}`, ctx, 3000),
    ]);
    const claims = await this.store.claims(m.id);
    const archive = await this.store.hypotheses(m.id);
    const [inv, cross] = batches;
    for (const [agent, batch] of [['inventor', inv], ['cross_domain', cross]] as const) {
      for (const p of batch.hypotheses ?? []) await this.admit(m, p, `${agent}:generate`, [], 0, claims, archive);
    }
  }

  /** Add a proposed hypothesis unless it duplicates a rejected one without new evidence. */
  private async admit(m: Mission, p: ProposedHypothesis, origin: string, parents: string[], generation: number, claims: Claim[], archive: Hypothesis[]) {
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
      scores: { novelty: +(1 - maxSimilarity(sig, archive)).toFixed(3) }, generation, visits: 0, value_sum: 0, created_cycle: m.cycle, updated_at: now(),
    };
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

    for (let round = 1; round <= Math.max(1, m.policy.debateRounds); round++) {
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

  private async score(m: Mission) {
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
    const pick = uctSelect(frontier);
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
    const existing = new Set((await this.store.experiments(m.id)).map(e => e.hypothesis_id));
    const candidates = (await this.store.hypotheses(m.id, "status IN ('feasible','unverified')"))
      .filter(h => !existing.has(h.id))
      .sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0))
      .slice(0, this.opts.maxExperimentsPerCycle ?? 2);
    for (const h of candidates) {
      const plan = await ask<{ kind: ExperimentKind; plan: string; metric: string; success_threshold: string; environment: string; control: string; prototype_code?: string }>(
        this.sup, 'experimenter', m,
        `Design the cheapest controlled experiment that could falsify this hypothesis. kind: desk (documentation check), simulation, prototype (code in a sandbox), or live (real platform, consenting test accounts only).
Fix the success threshold now. If kind is prototype or simulation, include prototype_code: a self-contained Node.js (ES module) script with no secrets and no network access to third-party platforms, which runs in under 60 seconds and prints, as its LAST stdout line, JSON {"passed": boolean, "metric_value": number, "result": string}.
Return {"kind","plan","metric","success_threshold","environment","control","prototype_code"?}.`,
        { hypothesis: h }, 3000);
      let kind: ExperimentKind = (['desk', 'simulation', 'prototype', 'live'] as const).includes(plan.kind) ? plan.kind : 'live';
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
    await this.store.addHistory(m.id, m.cycle, r.summary ?? '', (r.next_questions ?? []).map(q => q.question));
    for (const q of r.next_questions ?? []) await this.store.openGap(m.id, q.question, q.capability ?? null, m.cycle);

    const report = infeasibilityReport(await this.store.hypotheses(m.id));
    if (report.infeasible) {
      await this.store.addArtifact({ mission_id: m.id, hypothesis_id: null, kind: 'infeasibility_report', name: `cycle-${m.cycle}-infeasibility.json`, content: JSON.stringify(report, null, 2) });
      await this.store.decide(m.id, m.cycle, 'chief_scientist', 'no open hypotheses', 'every hypothesis is blocked or rejected; see infeasibility report');
    }
    await this.notifySignificant(m, report.infeasible);
    await this.reviewMethods(m);

    // Event-driven: schedule another cycle only if something is left to work on.
    const hasWork = (await this.store.openGaps(m.id)).length > 0 || report.openCount > 0;
    if (hasWork) await this.store.emit(m.id, 'cycle.start', {}, this.opts.cycleIntervalMs ?? 24 * 3600_000);
  }

  /** Tell the owner about verified results only: new verified claims, passed experiments, infeasibility proofs. */
  private async notifySignificant(m: Mission, infeasible: boolean) {
    const sinceIso = (await this.store.list<any>('decisions', 'mission_id=? AND cycle=?', [m.id, m.cycle], 'rowid LIMIT 1'))[0]?.created_at ?? now();
    const claims = (await this.store.claims(m.id)).filter(c => c.status === 'verified' && c.updated_at >= sinceIso && c.quote);
    const passed = (await this.store.experiments(m.id)).filter(e => e.status === 'passed' && e.updated_at >= sinceIso);
    if (!claims.length && !passed.length && !infeasible) return;
    const lines = [`${m.title} · cycle ${m.cycle}`];
    for (const c of claims.slice(0, 5)) lines.push(`Verified: ${c.text}`);
    for (const e of passed) lines.push(`Experiment passed: ${e.metric} = ${e.metric_value} (threshold ${e.success_threshold})`);
    if (infeasible) lines.push('Every current hypothesis is blocked or rejected; an infeasibility report with evidence was saved.');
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
      { metrics: await this.store.metrics(m.id), recent_decisions: (await this.store.list<any>('decisions', 'mission_id=?', [m.id], 'rowid DESC LIMIT 40')).map(d => `${d.agent}: ${d.action} - ${d.rationale}`), previous_changes: history.map(h => ({ role: h.role, content: h.content, status: h.status, outcome: h.outcome })) });
    if ('none' in r || !r.content) return;
    const ch: MethodChange = { id: uid('mch'), mission_id: m.id, role: r.role, content: r.content, rationale: r.rationale, status: 'pending', baseline: null, trial_from_cycle: null, outcome: null, created_at: now() };
    await this.store.insert('method_changes', ch as any);
    await this.store.requestApproval({ mission_id: m.id, kind: 'method_change', target_id: ch.id, summary: `Change ${r.role}: "${r.content}" — ${r.rationale}` });
  }

  // ------------------------------------------------------------------ human-in-the-loop

  private async approvalDecided(m: Mission, p: { approval_id: string; approved: boolean; note?: string }) {
    const ap = await this.store.get<any>('approvals', p.approval_id); if (!ap) return;
    await this.store.update('approvals', ap.id, { status: p.approved ? 'approved' : 'denied', decided_at: now(), note: p.note ?? null });
    if (ap.kind === 'experiment') await this.store.update('experiments', ap.target_id, { status: p.approved ? 'ready' : 'cancelled', updated_at: now() });
    if (ap.kind === 'method_change') {
      await this.store.update('method_changes', ap.target_id, p.approved
        ? { status: 'trial', baseline: await this.store.metrics(m.id), trial_from_cycle: m.cycle + 1 }
        : { status: 'denied' });
    }
    await this.store.decide(m.id, m.cycle, 'human', p.approved ? 'approved' : 'denied', ap.summary);
  }

  /** Results come from a human, a CI run or a sandbox. They are recorded as experiment evidence. */
  private async experimentResult(m: Mission, p: { experiment_id: string; passed: boolean; metric_value?: number; result: string; source_url?: string }) {
    const ex = await this.store.get<Experiment>('experiments', p.experiment_id); if (!ex) return;
    if (ex.status === 'awaiting_approval' || ex.status === 'cancelled') throw new Error(`experiment ${ex.id} is ${ex.status}; result refused`);
    await this.store.update('experiments', ex.id, { status: p.passed ? 'passed' : 'failed', result: p.result, metric_value: p.metric_value ?? null, updated_at: now() });
    const h = await this.store.get<Hypothesis>('hypotheses', ex.hypothesis_id); if (!h) return;
    await this.store.patchHypothesis(h.id, { status: p.passed ? 'validated' : 'failed', status_reason: `${ex.metric}: ${p.metric_value ?? 'n/a'} vs ${ex.success_threshold} — ${p.result}` });
    const src = await this.store.addSource({ mission_id: m.id, url: p.source_url ?? `experiment:${ex.id}`, title: `Experiment ${ex.id}`, kind: 'experiment', content_hash: null, excerpt: p.result.slice(0, 300) });
    await this.store.addClaim({ mission_id: m.id, text: `Experiment on "${h.title}" ${p.passed ? 'passed' : 'failed'}: ${p.result}`, status: 'verified', capability: null, effect: null, quote: null, source_ids: [src.id], verify_url: null });
    for (const [id, patch] of backprop(h.id, p.passed ? 1 : 0, await this.store.hypotheses(m.id))) await this.store.patchHypothesis(id, patch);
    // New evidence is a reason to think again.
    await this.store.emit(m.id, 'cycle.start');
  }
}
