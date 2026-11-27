// Reproducible benchmark: engine (N cycles) vs a one-prompt baseline, same model, same mission.
//   Record:  OPENAI_BASE_URL=... OPENAI_API_KEY=... OPENAI_MODEL=... OPENAI_PRICE=0,0 node dist/scripts/benchmark.js missions/telegram-acquisition.json 3
//   Replay:  node dist/scripts/benchmark.js missions/telegram-acquisition.json 3 --replay runs/<dir>
// Writes runs/<timestamp>/{tape.json, report.json, report.md}. A replay needs no model and no network.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { runBenchmark, reportMarkdown } from '../src/bench/benchmark.js';
import { emptyTape, recordingProvider, recordingTools, replayProvider, replayTools, type Tape } from '../src/bench/recording.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { webTools } from '../src/tools/research.js';
import { providersFromEnv } from '../src/worker/config.js';

const [seedPath = 'missions/telegram-acquisition.json', cyclesArg = '3'] = process.argv.slice(2).filter(a => !a.startsWith('--'));
const replayDir = process.argv.includes('--replay') ? process.argv[process.argv.indexOf('--replay') + 1] : null;
const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
const store = new Store(nodeSqlite());
await store.migrate(readFileSync('schema.sql', 'utf8'));

let tape: Tape, provider, tools;
if (replayDir) {
  tape = JSON.parse(readFileSync(`${replayDir}/tape.json`, 'utf8'));
  provider = replayProvider(tape); tools = replayTools(tape);
} else {
  const p = providersFromEnv(process.env as any).default;
  if (!p) { console.error('No model configured (set OPENAI_* or ANTHROPIC_* variables).'); process.exit(1); }
  tape = emptyTape();
  provider = recordingProvider(p, tape);
  tools = recordingTools(webTools({ allowlist: seed.mission.policy.fetchAllowlist, githubToken: process.env.GITHUB_TOKEN }), tape);
}
const report = await runBenchmark({ store, seed, provider, tools, cycles: Number(cyclesArg), log: console.log });
const dir = `runs/${new Date().toISOString().replace(/[:.]/g, '-')}${replayDir ? '-replay' : ''}`;
mkdirSync(dir, { recursive: true });
if (!replayDir) writeFileSync(`${dir}/tape.json`, JSON.stringify(tape));
writeFileSync(`${dir}/report.json`, JSON.stringify(report, null, 2));
writeFileSync(`${dir}/report.md`, reportMarkdown(report, replayDir ? `Replayed from ${replayDir}` : 'Live run with real model calls and real fetched sources; tape saved for replay.'));
console.log(`\nwrote ${dir}/report.md`);
