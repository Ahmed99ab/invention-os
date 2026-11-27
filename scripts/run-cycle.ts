// Local runner: one mission, real research tools, any configured model, SQLite file on disk.
//   ANTHROPIC_API_KEY=... ANTHROPIC_MODEL=... ANTHROPIC_PRICE=3,15 USD_PER_DAY=0.5 npm run cycle -- missions/telegram-acquisition.json
//   OPENAI_BASE_URL=... OPENAI_API_KEY=... OPENAI_MODEL=... OPENAI_PRICE=0,0 npm run cycle -- missions/x.json
import { readFileSync, existsSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { webTools } from '../src/tools/research.js';
import { providersFromEnv } from '../src/worker/config.js';

const seedPath = process.argv[2] ?? 'missions/telegram-acquisition.json';
const dbPath = process.env.DB_PATH ?? 'engine.sqlite';
const fresh = !existsSync(dbPath);
const store = new Store(nodeSqlite(dbPath));
await store.migrate(readFileSync('schema.sql', 'utf8'));
const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
if (process.env.USD_PER_DAY) { seed.mission.policy.budget.usdPerDay = Number(process.env.USD_PER_DAY); seed.mission.policy.budget.usdPerCycle = Number(process.env.USD_PER_DAY); }
let mission = seed.mission.id ? await store.mission(seed.mission.id) : null;
if (!mission) mission = await loadSeed(store, seed);
else if (process.env.USD_PER_DAY) await store.update('missions', mission.id, { policy: seed.mission.policy });

const providers = providersFromEnv(process.env as any);
if (!providers.default) { console.error('No model configured. Set ANTHROPIC_* or OPENAI_* variables.'); process.exit(1); }
const engine = new Engine(store, new Supervisor(store, providers), webTools({ allowlist: mission.policy.fetchAllowlist, githubToken: process.env.GITHUB_TOKEN, patentsViewKey: process.env.PATENTSVIEW_API_KEY }), { log: console.log, cycleIntervalMs: 24 * 3600_000 });
await engine.startCycle(mission.id);
await engine.drain(30);
const m = await store.metrics(mission.id);
console.log(`\n${fresh ? 'created' : 'updated'} ${dbPath}`, m);
for (const h of (await store.hypotheses(mission.id)).sort((a, b) => (b.scores.composite ?? 0) - (a.scores.composite ?? 0)))
  console.log(`${h.status.padEnd(10)} ${String(h.scores.composite ?? '-').padEnd(6)} ${h.title}${h.status_reason ? `  [${h.status_reason}]` : ''}`);
