// Makes a SQLite dump importable into Cloudflare D1, which refuses any single SQL statement over 100 KB
// (SQLITE_TOOBIG, backup restore test of 2026-11-29). The engine stores such rows through bound parameters, so a
// row can be larger than a statement may be. Every row of a table that has an oversized INSERT is re-written as an
// INSERT with its long text columns empty, followed by UPDATEs that append them in 40,000-character chunks, at the
// place of the table's first INSERT. All values are quoted by SQLite itself (quote()), nothing is parsed by hand.
// Usage: node scripts/d1-chunk.mjs in.sql out.sql   (prints what it re-wrote)
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync } from 'node:fs';

const [inp, out] = process.argv.slice(2);
const MAX = 90_000, CHUNK = 40_000;
const sql = readFileSync(inp, 'utf8');
const lines = sql.split('\n');
const tableOf = (l) => /^INSERT INTO "?([A-Za-z_][\w]*)"?[ (]/.exec(l)?.[1];
const big = new Set(lines.filter((l) => l.length > MAX).map(tableOf).filter(Boolean));
if (!big.size) { writeFileSync(out, sql); console.log('no statement over 90 KB: dump unchanged'); process.exit(0); }
const db = new DatabaseSync(':memory:');
db.exec(sql);
const q = (s) => `"${s.replace(/"/g, '""')}"`;
const regen = (t) => {
  const cols = db.prepare(`PRAGMA table_info(${q(t)})`).all().map((c) => c.name);
  const key = cols.includes('id') ? 'id' : 'rowid';
  const lens = cols.map((c) => `length(${q(c)})`).join(', ');
  const rows = db.prepare(`SELECT ${key === 'rowid' ? 'rowid AS __k, ' : ''}${cols.map((c, i) => `quote(${q(c)}) AS v${i}, length(${q(c)}) AS n${i}`).join(', ')}${key === 'id' ? ', quote("id") AS __k' : ''} FROM ${q(t)}`).all();
  const outl = []; let chunked = 0;
  for (const r of rows) {
    const vals = cols.map((c, i) => (typeof r[`n${i}`] === 'number' && r[`n${i}`] > CHUNK) ? "''" : r[`v${i}`]);
    outl.push(`INSERT INTO ${q(t)} (${cols.map(q).join(', ')}) VALUES(${vals.join(', ')});`);
    cols.forEach((c, i) => {
      const n = r[`n${i}`]; if (!(typeof n === 'number' && n > CHUNK)) return;
      chunked++;
      for (let at = 1; at <= n; at += CHUNK) {
        const part = db.prepare(`SELECT quote(substr(${q(c)}, ?, ?)) AS p FROM ${q(t)} WHERE ${key} = ${r.__k}`).get(at, CHUNK).p;
        outl.push(`UPDATE ${q(t)} SET ${q(c)} = ${q(c)} || ${part} WHERE ${key} = ${r.__k};`);
      }
    });
  }
  console.log(`${t}: ${rows.length} rows re-written, ${chunked} long value(s) split into ${CHUNK}-character chunks`);
  return outl;
};
const done = new Set(), res = [];
for (const l of lines) {
  const t = tableOf(l);
  if (t && big.has(t)) { if (!done.has(t)) { done.add(t); res.push(...regen(t)); } continue; }
  res.push(l);
}
writeFileSync(out, res.join('\n'));
