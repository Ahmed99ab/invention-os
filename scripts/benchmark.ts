// Three-arm benchmark at equal call budgets. Uses the same model pool as the engine:
// Workers AI over REST when CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN are set (free allocation),
// plus anything in MODEL_POOL. Writes runs/<time>/{tape.json, report.json, report.md}.
//   node dist/scripts/benchmark.js [mission.json] [budgetCalls]          live, recorded
//   node dist/scripts/benchmark.js [mission.json] [budgetCalls] --replay runs/<dir>   exact replay, no model, no network
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { runBenchmark, reportMarkdown } from '../src/bench/benchmark.js';
import { emptyTape, recordingProvider, recordingTools, replayProvider, replayTools, type Tape } from '../src/bench/recording.js';
import { runPrototype } from '../src/runner/prototype.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { webTools } from '../src/tools/research.js';
import { withProjectDossiers } from '../src/projects/index.js';
import { modelSpecsFromEnv } from '../src/worker/config.js';
import type { ModelSpec } from '../src/models/router.js';

const args = process.argv.slice(2);
const replayDir = args.includes('--replay') ? args[args.indexOf('--replay') + 1] : null;
const [seedPath = 'missions/telegram-acquisition.json', budget = '40'] = args.filter(a => !a.startsWith('--') && a !== replayDir);
const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
let tape: Tape, models: ModelSpec[], tools;
if (replayDir) {
  tape = JSON.parse(readFileSync(`${replayDir}/tape.json`, 'utf8'));
  models = [{ id: 'replay', family: 'replay', tier: 'large', provider: replayProvider(tape) }];
  tools = replayTools(tape);
} else {
  tape = emptyTape();
  models = modelSpecsFromEnv(process.env as any).map(m => ({ ...m, provider: recordingProvider(m.provider, tape) }));
  if (!models.length) { console.error('No models configured: set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN, or MODEL_POOL.'); process.exit(1); }
  tools = recordingTools(withProjectDossiers(webTools({ allowlist: seed.mission.policy.fetchAllowlist, githubToken: process.env.GITHUB_TOKEN })), tape);
}
const report = await runBenchmark({
  newDb: () => nodeSqlite(), schema: readFileSync('schema.sql', 'utf8'), seed, models, tools,
  budgetCalls: Number(budget), runPrototype: code => runPrototype(code, 60_000), log: console.log,
});
const dir = `runs/${new Date().toISOString().replace(/[:.]/g, '-')}${replayDir ? '-replay' : ''}`;
mkdirSync(dir, { recursive: true });
if (!replayDir) writeFileSync(`${dir}/tape.json`, JSON.stringify(tape));
writeFileSync(`${dir}/report.json`, JSON.stringify(report, null, 2));
writeFileSync(`${dir}/report.md`, reportMarkdown(report, replayDir ? `Replayed exactly from ${replayDir}` : 'Live run: real model calls and real fetched sources. The tape in this folder replays it exactly.'));
console.log(`\nwrote ${dir}/report.md`);
