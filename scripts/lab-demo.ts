// Runs the lab's acceptance experiments and writes runs/lab/*.json plus a markdown summary.
//   npx tsx scripts/lab-demo.ts            (all)
//   npx tsx scripts/lab-demo.ts telegram   (one, by key)
import { mkdirSync, writeFileSync } from 'node:fs';
import { runExperiment, optimize, type Report } from '../src/lab/experiment.js';
import { ACCEPTANCE } from '../src/lab/acceptance.js';


const only = process.argv[2];
mkdirSync('runs/lab', { recursive: true });
const out: Record<string, Report> = {};
for (const [k, spec] of Object.entries(ACCEPTANCE)) {
  if (only && k !== only) continue;
  const r = runExperiment(spec); out[k] = r;
  writeFileSync(`runs/lab/${k}.json`, JSON.stringify(r, null, 1));
  const m = spec.hypothesis.metric;
  console.log(`\n== ${k}: ${spec.title}\n verdict ${r.verdict} (baseline ${r.baseline_verdict}); ${r.verdict_reason}`);
  for (const a of r.arms) console.log(`  ${a.name.padEnd(16)} ${m}=${a.metrics[m].mean.toPrecision(4)} [${a.metrics[m].lo.toPrecision(4)}, ${a.metrics[m].hi.toPrecision(4)}] n=${a.replications}${a.compliance.length ? ' NON-COMPLIANT: ' + a.compliance.map(c => c.rule).join(',') : ''}`);
  console.log(`  depends on: ${r.depends_on.join(', ') || 'none'}; ${r.cost.simulated_events.toLocaleString()} events, ${r.cost.compute_ms} ms${r.cost.stopped_by_budget ? ' (budget stop)' : ''}`);
}
if (!only || only === 'optimize') {
  const o = optimize({ model: 'human_campaign', base: { population: 1000, days: 14, topic: 'pets', lang: 'ar', solicited: true }, space: { perDay: [1, 2, 3, 4], quality: [0.4, 0.7, 0.9], targeting: ['all', 'interested'] }, objective: 'acts_per_1k_msgs', constraints: [{ metric: 'spam_rate', max: 0.015 }, { metric: 'retained', min: 0.8 }], seed: 61 });
  writeFileSync('runs/lab/optimize.json', JSON.stringify(o, null, 1));
  console.log(`\n== optimize: best ${JSON.stringify(o.best?.inputs)} acts/1k=${o.best?.metrics.acts_per_1k_msgs.toFixed(1)}; ${o.infeasible}/${o.candidates} infeasible; ${o.cost.compute_ms} ms`);
}
