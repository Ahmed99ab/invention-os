import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';

const schema = readFileSync(new URL('../../schema.sql', import.meta.url), 'utf8');

// D1's free plan counts every row a query scans. The lookups made on every model call and every alarm must use an
// index, never a full table scan (2026-11-30 outage until the daily reset).
test('hot lookups use indexes, not full table scans', async () => {
  const s = new Store(nodeSqlite()); await s.migrate(schema);
  const t = '2026-11-30T00:00:00Z';
  const hot: [string, unknown[]][] = [
    ['SELECT model, SUM(tokens_in) tin, COUNT(*) n FROM costs WHERE provider=? AND created_at>=? GROUP BY model', ['groq', t]],
    ['SELECT SUM(usd) usd, COUNT(*) calls FROM costs WHERE mission_id=? AND created_at>=?', ['m', t]],
    ['SELECT COUNT(*) n FROM costs WHERE created_at >= ?', [t]],
    ["SELECT * FROM experiments WHERE kind='compute' AND status IN ('ready','running')", []],
    ['SELECT * FROM experiments WHERE mission_id=?', ['m']],
    ['SELECT * FROM decisions WHERE mission_id=? ORDER BY created_at DESC LIMIT 20', ['m']],
    ["SELECT COUNT(*) n FROM claims c WHERE mission_id=? AND status='verified' AND updated_at>=? AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.kind='seed' AND c.source_ids LIKE '%'||s.id||'%' AND c.quote IS NULL)", ['m', t]],
    ["SELECT * FROM sources WHERE url=? AND IFNULL(content_hash,'')=IFNULL(?,'')", ['u', null]],
    ['SELECT MIN(created_at) t FROM decisions WHERE mission_id=? AND cycle>=?', ['m', 1]],
    ["SELECT COUNT(*) AS n FROM events e JOIN missions m ON m.id = e.mission_id WHERE e.status='pending' AND e.run_after <= ? AND m.status='active'", [t]],
  ];
  // Newest-first decision lists must read only LIMIT rows from the index, not every decision of the mission and sort.
  for (const q of ['SELECT * FROM decisions WHERE mission_id=? ORDER BY created_at DESC, rowid DESC LIMIT 40']) {
    const plan = (await s.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, ['m'])).map(r => r.detail).join(' | ');
    assert.doesNotMatch(plan, /TEMP B-TREE FOR ORDER BY/, `${q}\n  ${plan}`);
  }
  for (const [q, p] of hot) {
    const plan = (await s.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, p)).map(r => r.detail).join(' | ');
    assert.doesNotMatch(plan, /(^|\| )SCAN (costs|experiments|decisions|events|sources|claims|s|c|e)\b/, `${q}\n  ${plan}`);
  }
});
