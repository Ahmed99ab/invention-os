// Runs one full cycle of the Telegram mission with the scripted offline lab (no network, no model cost)
// and prints the same JSON the dashboard reads. Useful to see the engine end to end.
import { readFileSync, writeFileSync } from 'node:fs';
import { Engine } from '../src/engine/engine.js';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { fakeTools, lab } from '../test/fixtures.js';

const store = new Store(nodeSqlite());
await store.migrate(readFileSync('schema.sql', 'utf8'));
const engine = new Engine(store, new Supervisor(store, { default: lab() }), fakeTools(), { cycleIntervalMs: 3600_000, log: console.log });
const m = await loadSeed(store, JSON.parse(readFileSync('missions/telegram-acquisition.json', 'utf8')));
await engine.startCycle(m.id);
await engine.drain(40);
const id = m.id;
const state = {
  missions: await store.missions(), mission: await store.mission(id), hypotheses: await store.hypotheses(id), claims: await store.claims(id),
  sources: await store.list('sources', 'mission_id=?', [id]), gaps: await store.list('gaps', 'mission_id=?', [id]),
  experiments: await store.experiments(id), approvals: await store.list('approvals', 'mission_id=?', [id]),
  decisions: await store.list('decisions', 'mission_id=?', [id], 'rowid DESC'), history: await store.list('history', 'mission_id=?', [id]),
  artifacts: await store.list('artifacts', 'mission_id=?', [id]), metrics: await store.metrics(id), method_changes: await store.methodChanges(id),
  costs: { today: await store.spent('1970-01-01', id), total: await store.spent('1970-01-01', id) },
  events: await store.list('events', "mission_id=? AND status IN ('pending','deferred','failed')", [id]),
};
writeFileSync(process.argv[2] ?? 'demo-state.json', JSON.stringify(state, null, 1));
console.log('\nmetrics', state.metrics);
for (const h of state.hypotheses) console.log(h.status.padEnd(10), String(h.scores.composite ?? '-').padEnd(6), h.title, h.status_reason ? `[${h.status_reason}]` : '');
