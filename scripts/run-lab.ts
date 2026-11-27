// Pulls queued virtual-lab experiments from the deployed engine, runs them here (GitHub Actions has the CPU a
// 50,000-event simulation needs; a Worker does not), and posts each full report back.
// Run by .github/workflows/prototypes.yml, or locally: ENGINE_URL=... ENGINE_TOKEN=... node dist/scripts/run-lab.js
import { runExperiment, type ExperimentSpec } from '../src/lab/experiment.js';

const base = process.env.ENGINE_URL, token = process.env.ENGINE_TOKEN;
if (!base || !token) { console.error('ENGINE_URL and ENGINE_TOKEN are required'); process.exit(1); }
const h: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
  ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET ?? '' } : {}) };
const deadline = Date.now() + 12 * 60_000;   // stay inside the job's timeout; unfinished runs are re-queued later
const queue: { id: string; spec: ExperimentSpec }[] = await (await fetch(`${base}/api/lab/queue?limit=5`, { headers: h })).json();
console.log(`${queue.length} lab experiment(s) queued`);
for (const q of queue) {
  if (Date.now() > deadline) { console.log('time budget reached; the rest will run next time'); break; }
  let body: any;
  try {
    const left = deadline - Date.now();
    const r = runExperiment({ ...q.spec, budget: { ...(q.spec.budget ?? {}), maxMs: Math.min(q.spec.budget?.maxMs ?? 300_000, left) } });
    console.log(q.id, r.verdict, `${r.cost.simulated_events} events in ${r.cost.compute_ms} ms`);
    body = { report: r };
  } catch (e) { console.log(q.id, 'FAILED', (e as Error).message); body = { error: (e as Error).message }; }
  const res = await fetch(`${base}/api/lab/runs/${q.id}/report`, { method: 'POST', headers: h, body: JSON.stringify(body) });
  if (!res.ok) console.log(q.id, 'report rejected', res.status, await res.text());
}
