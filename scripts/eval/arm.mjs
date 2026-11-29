// Measured-gain gate, one arm: runs a patch writer (main's or a candidate's compiled code) on the gate's tasks INSIDE
// the sandbox (no network, no secrets, separate user). Its only way out is the gate's model socket, which forwards a
// plain model call and nothing else. Usage: node arm.mjs <dist dir of the arm> <tasks.json> <socket> <out.json>
// This file is the gate's (protected), not the candidate's: the candidate's code is only imported from its dist dir.
import { readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';

const [distDir, tasksFile, sock, outFile] = process.argv.slice(2);
const tasks = JSON.parse(readFileSync(tasksFile, 'utf8'));
const call = (body) => new Promise((resolve, reject) => {
  const req = request({ socketPath: sock, path: '/complete', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
    let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
  });
  req.on('error', reject); req.end(JSON.stringify(body));
});

const { writePatch } = await import(`${distDir}/src/kernel/kernel.js`);
const { Store } = await import(`${distDir}/src/store/store.js`);
const { nodeSqlite } = await import(`${distDir}/src/store/node-sqlite.js`);
const store = new Store(nodeSqlite());
await store.migrate(readFileSync(`${distDir}/schema.sql`, 'utf8'));
// The arm's own patch writer runs unchanged; only the model call is answered through the socket.
const sup = { async call(role, mission, req) {
  const r = await call({ system: req.system, user: req.user, maxTokens: req.maxTokens });
  if (!r.ok) throw new Error(r.reason ?? 'model call refused');
  await store.addCost({ mission_id: null, cycle: null, role, provider: 'gate', model: 'gate', tokens_in: 0, tokens_out: 0, usd: 0 });
  return { text: r.text, provider: 'gate', model: 'gate', usd: 0 };
} };
const engine = { store, sup };

const out = [];
for (const t of tasks) {
  const t0 = Date.now();
  let p;
  try { p = await writePatch(engine, { kind: 'repair', ...t.prompt }); } catch (e) { p = { ok: false, reason: String(e?.message ?? e).slice(0, 300) }; }
  out.push({ id: t.id, patch: p, seconds: Math.round((Date.now() - t0) / 1000) });
  console.log(`${t.id}: ${p?.ok ? 'patch' : `no patch (${String(p?.reason ?? '').slice(0, 120)})`}`);
}
writeFileSync(outFile, JSON.stringify(out));
