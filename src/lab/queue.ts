// Lab bookkeeping in D1. Experiments are queued here (by the research engine or the owner), run by the scheduled
// runner on GitHub Actions (a Worker's CPU budget is too small for 50,000-event simulations), and stored with their
// full report. A spec that already ran with the same hash is reused instead of re-run.
import type { Store } from '../store/store.js';
import { now, uid } from '../util.js';
import { specHash, validateSpec, type ExperimentSpec, type Report } from './experiment.js';
import { MODELS } from './models.js';
import { PLATFORMS } from './platforms.js';

export interface LabRun {
  id: string; project_id: string | null; mission_id: string | null; experiment_id: string | null; title: string;
  spec: ExperimentSpec; spec_hash: string; status: 'queued' | 'running' | 'done' | 'failed'; verdict: string | null;
  report: Report | null; error: string | null; created_at: string; updated_at: string;
}

export async function enqueueLab(store: Store, spec: ExperimentSpec, ctx: { project_id?: string | null; mission_id?: string | null; experiment_id?: string | null } = {}) {
  const err = validateSpec(spec); if (err) throw new Error(err);
  const hash = specHash(spec);
  const prior = (await store.list<LabRun>('lab_runs', "spec_hash=? AND status='done'", [hash], 'created_at DESC LIMIT 1'))[0];
  const row: LabRun = {
    id: uid('lab'), project_id: ctx.project_id ?? spec.project_id ?? null, mission_id: ctx.mission_id ?? spec.mission_id ?? null, experiment_id: ctx.experiment_id ?? null,
    title: spec.title.slice(0, 200), spec, spec_hash: hash, status: prior ? 'done' : 'queued', verdict: prior?.verdict ?? null,
    report: prior?.report ?? null, error: null, created_at: now(), updated_at: now(),
  };
  await store.insert('lab_runs', row as any);
  return { run: row, reused: !!prior };
}

/** Hands queued runs to the runner and marks them running. Runs stuck in 'running' for 6 hours are re-queued. */
export async function claimLab(store: Store, limit = 5) {
  const stale = new Date(Date.now() - 6 * 3600_000).toISOString();
  for (const r of await store.list<LabRun>('lab_runs', "status='running' AND updated_at < ?", [stale])) await store.update('lab_runs', r.id, { status: 'queued', updated_at: now() });
  const q = await store.list<LabRun>('lab_runs', "status='queued'", [], `created_at LIMIT ${Math.max(1, Math.min(20, limit))}`);
  for (const r of q) await store.update('lab_runs', r.id, { status: 'running', updated_at: now() });
  return q.map(r => ({ id: r.id, spec: r.spec }));
}

export async function finishLab(store: Store, id: string, body: { report?: Report; error?: string }) {
  const r = await store.get<LabRun>('lab_runs', id); if (!r) return null;
  if (body.report && (body.report.spec_hash !== r.spec_hash || body.report.simulated !== true)) throw new Error('report does not match the queued spec');
  await store.update('lab_runs', id, body.report
    ? { status: 'done', verdict: body.report.verdict, report: body.report, error: null, updated_at: now() }
    : { status: 'failed', error: String(body.error ?? 'unknown error').slice(0, 2000), updated_at: now() });
  return store.get<LabRun>('lab_runs', id);
}

/** What the experimenter agent may ask the lab for, in a compact form for its prompt. */
export function labCatalogue() {
  return {
    models: Object.values(MODELS).map(m => ({ id: m.id, needs_platform: m.needsPlatform, metrics: Object.keys(m.metrics), method: m.method.slice(0, 240) })),
    platforms: Object.values(PLATFORMS).map(p => p.id),
    inputs: {
      api_workload: 'events, chats?, groups?, groupShare?, strategy: naive|paced|per_chat_queue, concurrency',
      human_campaign: 'population, days, topic (pets|tech|shopping|news|religion_culture|sports|health|local_services), lang ar|en|both, solicited, perDay, familiarity 0-1, asksPersonalData, quality 0-1, priceUsd?, targeting all|interested',
      propagation: 'population, seeds, seedStrategy random|hubs, topic, lang, quality',
      content_launch: 'days, audience, startFollowers, postsPerDay, topic, lang, quality',
      combined_broadcast: 'subscribers, strategy, targeting, topic, lang, quality, familiarity, halfLifeMin',
    },
    spec_shape: '{title, hypothesis:{text, metric, treatment, control, direction: higher|lower, minEffect, relative?}, model, platform?, base:{...inputs}, arms:[{name, inputs:{...}, actions?:[...]}], seed}',
  };
}
