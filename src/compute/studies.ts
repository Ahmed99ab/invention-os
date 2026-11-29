// Biology lab: studies the engine designs itself on real public data.
//
//   discover  the Experimenter turns a hypothesis into GEO search terms; the engine searches NCBI GEO (E-utilities,
//             public, read-only, free) and keeps a catalogue of human single-cell series per mission
//   design    the Experimenter picks two independent series (development and held-out test) and assigns each sample
//             to case or control from its GEO description; the code below checks the design, never a model
//   prepare   the runner downloads and processes the cohorts with the template plug-in (lab/benchmarks/scrna-study-v1,
//             lab/bio/scrna.py) and reports back; a study that cannot be built is marked unusable with the reason
//   run       the study is an ordinary benchmark for the compute lab (pre-registration, iterations, held-out test)
//
// Nothing here is a result. A study is a design; only the runner's evaluator produces numbers.
import { ask } from '../agents/roles.js';
import type { Engine } from '../engine/engine.js';
import type { Experiment, Hypothesis, Mission } from '../types.js';
import { now, sha256 } from '../util.js';
import { STUDIES_KEY, benchmarks, type Benchmark } from './benchmarks.js';
import { EVIDENCE_CLASSES } from './outputs.js';

export interface GeoSample { accession: string; title: string }
export interface GeoSeries { accession: string; title: string; summary: string; n_samples: number; samples: GeoSample[]; suppfile: string; pubmed: string[]; single_cell: boolean }
export interface Catalogue { searched: string[]; series: Record<string, GeoSeries> }
export interface Cohort { gse: string; title: string; case: string[]; control: string[]; case_label: string; control_label: string; pubmed: string[] }
export interface Study {
  id: string; template: string; mission_id: string; hypothesis_id: string; question: string; area: string; cell_type: string;
  dev: Cohort; test: Cohort; assumptions: string; status: 'designed' | 'prepared' | 'unusable'; reason?: string; prepared?: unknown;
  created_at: string; updated_at: string;
}
/** Reads one E-utilities path (relative to https://eutils.ncbi.nlm.nih.gov/entrez/eutils/) and returns its JSON. */
export type GeoFetch = (path: string) => Promise<any>;

export const MIN_SAMPLES = 3, MAX_SAMPLES = 16, MAX_SERIES_SAMPLES = 300;
/** GEO lists the file types of a series' supplementary files; per-sample 10x formats are what lab/bio/scrna.py reads
 *  (from the series' RAW archive). Seurat or R objects and plain tables are not read. */
export const READABLE = /\b(MTX|H5|TAR)\b/i;
const SINGLE_CELL = /single[- ]?cell|single[- ]nucle|scRNA|snRNA|10x|chromium|droplet/i;
const catKey = (missionId: string) => `bio:catalogue:${missionId}`;
const clip = (v: unknown, n: number) => String(v ?? '').slice(0, n);

export async function catalogue(engine: Engine, missionId: string): Promise<Catalogue> {
  try { return { searched: [], series: {}, ...JSON.parse((await engine.store.getSystem(catKey(missionId))) ?? '{}') }; } catch { return { searched: [], series: {} }; }
}
export async function studies(engine: Engine): Promise<Record<string, Study>> {
  try { return JSON.parse((await engine.store.getSystem(STUDIES_KEY)) ?? '{}'); } catch { return {}; }
}
async function saveStudies(engine: Engine, all: Record<string, Study>) { await engine.store.setSystem(STUDIES_KEY, JSON.stringify(all)); }

/** Human high-throughput sequencing series on GEO for a search term, with their samples. */
export async function geoSearch(geo: GeoFetch, term: string, max = 20): Promise<GeoSeries[]> {
  const q = `(${term}) AND gse[ETYP] AND "Homo sapiens"[Organism] AND "expression profiling by high throughput sequencing"[DataSet Type]`;
  const s = await geo(`esearch.fcgi?db=gds&retmode=json&retmax=${max}&term=${encodeURIComponent(q)}`);
  const ids: string[] = (s?.esearchresult?.idlist ?? []).filter((x: unknown) => /^\d+$/.test(String(x))).slice(0, max);
  if (!ids.length) return [];
  const r = (await geo(`esummary.fcgi?db=gds&retmode=json&id=${ids.join(',')}`))?.result ?? {};
  const out: GeoSeries[] = [];
  for (const id of r.uids ?? ids) {
    const x = r[id]; if (!x || !/^GSE\d+$/.test(String(x.accession ?? ''))) continue;
    const text = `${x.title} ${x.summary}`;
    out.push({
      accession: x.accession, title: clip(x.title, 300), summary: clip(x.summary, 1500), n_samples: Number(x.n_samples) || 0,
      samples: (Array.isArray(x.samples) ? x.samples : []).filter((y: any) => /^GSM\d+$/.test(String(y?.accession ?? ''))).slice(0, MAX_SERIES_SAMPLES).map((y: any) => ({ accession: y.accession, title: clip(y.title, 200) })),
      suppfile: clip(x.suppfile, 100), pubmed: (Array.isArray(x.pubmedids) ? x.pubmedids : []).map(String).slice(0, 10), single_cell: SINGLE_CELL.test(text),
    });
  }
  return out;
}

/** Checks a proposed design against the catalogue and the template. Returns the study or the reason it was refused. */
export async function validStudy(raw: any, cat: Catalogue, tpl: Benchmark, ctx: { mission_id: string; hypothesis_id: string }): Promise<Study | string> {
  if (!raw || typeof raw !== 'object') return 'no design';
  const area = String(raw.area ?? ''), cell = String(raw.cell_type ?? '');
  if (!tpl.areas?.includes(area)) return `area "${area}" is not one of ${tpl.areas?.join(', ')}`;
  if (!tpl.cell_types?.includes(cell)) return `cell type "${cell}" is not one of ${tpl.cell_types?.join(', ')}`;
  const cohorts: Cohort[] = [];
  for (const split of ['dev', 'test'] as const) {
    const c = raw[split] ?? {}, gse = String(c.gse ?? '');
    const s = cat.series[gse];
    if (!s) return `${split}: ${gse || 'no series'} was not found by the engine's own GEO search`;
    if (!s.single_cell) return `${split}: ${gse} does not describe single-cell data`;
    if (!READABLE.test(s.suppfile)) return `${split}: ${gse} has no per-sample 10x files (supplementary types: ${s.suppfile || 'none'})`;
    const own = new Set(s.samples.map(x => x.accession));
    const list = (v: unknown): string[] => [...new Set((Array.isArray(v) ? v : []).map(x => String(x)))];
    const caseS = list(c.case), ctrl = list(c.control);
    for (const [name, l] of [['case', caseS], ['control', ctrl]] as const) {
      if (l.length < MIN_SAMPLES || l.length > MAX_SAMPLES) return `${split}: ${l.length} ${name} samples (${MIN_SAMPLES} to ${MAX_SAMPLES} needed, so sample-level uncertainty can be estimated)`;
      const foreign = l.filter(x => !own.has(x));
      if (foreign.length) return `${split}: ${foreign.slice(0, 3).join(', ')} are not samples of ${gse}`;
    }
    if (caseS.some(x => ctrl.includes(x))) return `${split}: a sample is both case and control`;
    const cl = clip(c.case_label, 80).trim(), ol = clip(c.control_label, 80).trim();
    if (!cl || !ol) return `${split}: case and control labels are required`;
    cohorts.push({ gse, title: s.title, case: caseS.sort(), control: ctrl.sort(), case_label: cl, control_label: ol, pubmed: s.pubmed });
  }
  const [dev, test] = cohorts;
  if (dev.gse === test.gse) return 'development and test must be different series';
  if (dev.pubmed.some(p => test.pubmed.includes(p))) return `the two series come from the same publication (PubMed ${dev.pubmed.find(p => test.pubmed.includes(p))}): not independent`;
  const question = clip(raw.question, 400).trim(); if (!question) return 'the study needs a question';
  const canon = JSON.stringify({ t: tpl.id, cell, dev: [dev.gse, dev.case, dev.control], test: [test.gse, test.case, test.control] });
  const id = `${area.replace(/_/g, '')}-study-${(await sha256(canon)).slice(0, 8)}`;
  return { id, template: tpl.id, ...ctx, question, area, cell_type: cell, dev, test, assumptions: clip(raw.assumptions, 600), status: 'designed', created_at: now(), updated_at: now() };
}

/** Designs (or reuses) a study for a hypothesis. Returns the study's benchmark, or the reason no study fits. */
export async function designStudy(engine: Engine, m: Mission, h: Hypothesis, tpl: Benchmark, geo: GeoFetch): Promise<Benchmark | string> {
  const cat = await catalogue(engine, m.id);
  const t = await ask<{ terms: string[] }>(engine.sup, 'experimenter', m,
    `Find public human single-cell RNA-seq data on NCBI GEO that could test this hypothesis. Give up to 3 short GEO search terms (plain keywords, for example "keloid fibroblast single cell"). Terms already searched are listed; do not repeat them.
Return {"terms": string[]}.`,
    { hypothesis: { title: h.title, mechanism: h.mechanism }, already_searched: cat.searched.slice(-30) }, 400);
  const terms = (Array.isArray(t?.terms) ? t.terms : []).map(x => clip(x, 120).trim()).filter(x => x && !cat.searched.includes(x)).slice(0, 3);
  for (const term of terms) {
    try { for (const s of await geoSearch(geo, term)) cat.series[s.accession] = s; cat.searched.push(term); }
    catch (e) { await engine.store.decide(m.id, m.cycle, 'experimenter', 'GEO search failed', `"${term}": ${(e as Error).message.slice(0, 200)}`); }
  }
  await engine.store.setSystem(catKey(m.id), JSON.stringify(cat));
  const usable = Object.values(cat.series).filter(s => s.single_cell && READABLE.test(s.suppfile) && s.n_samples >= 2 * MIN_SAMPLES);
  if (usable.length < 2) return `fewer than two usable single-cell series found (searched: ${cat.searched.slice(-6).join('; ') || 'nothing'})`;
  const all = await studies(engine);
  const d = await ask<any>(engine.sup, 'experimenter', m,
    `Design a computational study of the hypothesis on two of these public GEO series: one for development, an INDEPENDENT one (another group, another publication) for the held-out test. Use only the samples listed, and assign each one you use to "case" or "control" from its description alone; leave out any sample whose group is unclear, and say what you assumed. Use ${MIN_SAMPLES} to ${MAX_SAMPLES} samples per group in each series. Choose the cell type the hypothesis is about (one of ${tpl.cell_types?.join(', ')}) and the area (one of ${tpl.areas?.join(', ')}). Case means the state the hypothesis says the programme marks (for example fibrotic, scarring, adult) and control the other (for example healthy, scarless, fetal). If no pair of series fits, say so.
Return {"possible": boolean, "reason": string, "question": string, "area": string, "cell_type": string, "assumptions": string, "dev": {"gse": string, "case": [GSM...], "control": [GSM...], "case_label": string, "control_label": string}, "test": {same fields}}.`,
    { hypothesis: { title: h.title, mechanism: h.mechanism }, series: usable.slice(0, 12).map(s => ({ ...s, summary: clip(s.summary, 600), samples: s.samples.slice(0, 80) })), existing_studies: Object.values(all).filter(s => s.mission_id === m.id).map(s => ({ id: s.id, question: s.question, status: s.status, reason: s.reason })) }, 2500);
  if (!d?.possible) return `no study fits: ${clip(d?.reason, 300) || 'no reason given'}`;
  const st = await validStudy(d, cat, tpl, { mission_id: m.id, hypothesis_id: h.id });
  if (typeof st === 'string') { await engine.store.decide(m.id, m.cycle, 'experimenter', 'study design refused', `"${h.title}": ${st}`); return `design refused: ${st}`; }
  if (all[st.id]?.status === 'unusable') return `the same design was already found unusable: ${all[st.id].reason}`;
  if (!all[st.id]) { all[st.id] = st; await saveStudies(engine, all); }
  await engine.store.decide(m.id, m.cycle, 'experimenter', 'designed study', `${st.id} for "${h.title}": ${st.cell_type} cells; development ${st.dev.gse} (${st.dev.case.length} ${st.dev.case_label} vs ${st.dev.control.length} ${st.dev.control_label}), held-out test ${st.test.gse} (${st.test.case.length} vs ${st.test.control.length}). Assumptions: ${st.assumptions || 'none stated'}`);
  return (await benchmarks(engine.store))[st.id] ?? 'study registered but its template is not';
}

/** The runner's report on building a study's data. A failed build makes the study unusable and frees its hypotheses. */
export async function studyPrepared(engine: Engine, id: string, body: { ok?: boolean; summary?: unknown; error?: string }) {
  const all = await studies(engine), st = all[id];
  if (!st) return { status: 404, error: 'unknown study' };
  if (body.ok) { st.status = 'prepared'; st.prepared = JSON.parse(JSON.stringify(body.summary ?? {}).slice(0, 20000)); st.reason = undefined; }
  else { st.status = 'unusable'; st.reason = clip(body.error, 500) || 'data preparation failed'; }
  st.updated_at = now(); await saveStudies(engine, all);
  const m = await engine.store.mission(st.mission_id);
  if (!body.ok) {
    for (const ex of await engine.store.list<Experiment>('experiments', "kind='compute' AND status IN ('ready','running')")) {
      if (!ex.success_threshold.includes(`"benchmark":"${id}"`)) continue;
      await engine.store.update('experiments', ex.id, { status: 'cancelled', result: `NOT RUN: the study's data could not be built (${st.reason})`, updated_at: now() });
      await engine.store.patchHypothesis(ex.hypothesis_id, { status: 'feasible' });
    }
  }
  if (m) await engine.store.decide(m.id, m.cycle, 'compute_lab', body.ok ? 'study data built' : 'study unusable', `${id}: ${body.ok ? 'both cohorts built on the runner' : st.reason}`);
  return { ok: true, status: st.status };
}

/** The mission's research map: hypotheses with their evidence class, studies, and public data not yet used. */
export async function ledger(engine: Engine, missionId: string) {
  const m = await engine.store.mission(missionId); if (!m) return { error: 'unknown mission' };
  const hyps = await engine.store.hypotheses(missionId);
  const exps = (await engine.store.experiments(missionId)).filter(e => e.kind === 'compute');
  const all = Object.values(await studies(engine)).filter(s => s.mission_id === missionId);
  const cat = await catalogue(engine, missionId);
  const used = new Set(all.flatMap(s => [s.dev.gse, s.test.gse]));
  const cls = (h: Hypothesis) => {
    const ran = exps.filter(e => e.hypothesis_id === h.id && (e.status === 'passed' || e.status === 'failed'));
    return ran.length ? 'computational_result' : 'unverified_hypothesis';
  };
  const order = ['validated', 'testing', 'feasible', 'unverified', 'proposed', 'failed', 'rejected', 'blocked'];
  return {
    mission: { id: m.id, title: m.title, cycle: m.cycle },
    evidence_classes: EVIDENCE_CLASSES,
    hypotheses: hyps.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || (b.scores.composite ?? 0) - (a.scores.composite ?? 0)).map(h => ({
      id: h.id, title: h.title, status: h.status, reason: h.status_reason, evidence_class: cls(h), composite: h.scores.composite ?? null,
      experiments: exps.filter(e => e.hypothesis_id === h.id).map(e => { let b = ''; try { b = JSON.parse(e.success_threshold).benchmark; } catch { /* old */ } return { id: e.id, benchmark: b, status: e.status, metric: e.metric, value: e.metric_value }; }),
    })),
    studies: all.map(s => ({ id: s.id, question: s.question, cell_type: s.cell_type, status: s.status, reason: s.reason ?? null, dev: `${s.dev.gse}: ${s.dev.case.length} ${s.dev.case_label} vs ${s.dev.control.length} ${s.dev.control_label}`, test: `${s.test.gse}: ${s.test.case.length} ${s.test.case_label} vs ${s.test.control.length} ${s.test.control_label}`, assumptions: s.assumptions })),
    unexplored_data: Object.values(cat.series).filter(s => s.single_cell && !used.has(s.accession)).slice(0, 40).map(s => ({ accession: s.accession, title: s.title, samples: s.n_samples })),
    searched: cat.searched,
  };
}
