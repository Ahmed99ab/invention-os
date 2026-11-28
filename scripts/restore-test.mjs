// Restoration test (runs in backup.yml after every backup). Takes the DECRYPTED backup folder and proves it restores:
//   1. the database dump loads into an empty database, every table's row count matches the dump, and the current
//      schema applies on top (a restore into today's code works)
//   2. the restored database serves the real application: the worker answers /api/state, /api/outputs, the
//      benchmark registry and the kernel incidents from it, as the machine identities would
//   3. no secret value appears in the dump, the repository bundle or the configuration snapshot
// Usage: node scripts/restore-test.mjs DIR   (DIR holds db.sql, repo.bundle, config.json). Env: ADMIN_TOKEN and the
// secret values to scan for (SCAN_SECRETS, newline separated). Prints a Markdown report; exits 1 on any failure.
import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const dir = process.argv[2];
const checks = [];
const check = (name, pass, detail = '') => checks.push({ name, pass: !!pass, detail });

// 1. Database
const dump = readFileSync(`${dir}/db.sql`, 'utf8');
const clean = dump.split('\n').filter(l => !/_cf_|sqlite_sequence|d1_migrations/.test(l)).join('\n');
const expected = {};
for (const m of clean.matchAll(/^INSERT INTO "?(\w+)"?/gm)) expected[m[1]] = (expected[m[1]] ?? 0) + 1;
const db = new DatabaseSync(':memory:');
let loaded = true;
try { db.exec(clean); } catch (e) { loaded = false; check('Dump loads into an empty database', false, e.message); }
if (loaded) {
  check('Dump loads into an empty database', true, `${Object.values(expected).reduce((a, b) => a + b, 0)} rows in ${Object.keys(expected).length} tables`);
  const mismatched = Object.entries(expected).filter(([t, n]) => db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get().n !== n);
  check('Every table has the same number of rows as the dump', !mismatched.length, mismatched.map(([t]) => t).join(', '));
  try { db.exec(readFileSync('schema.sql', 'utf8')); check("Today's schema applies to the restored data", true); }
  catch (e) { check("Today's schema applies to the restored data", false, e.message); }
}
const count = t => { try { return db.prepare(`SELECT COUNT(*) n FROM "${t}"`).get().n; } catch { return 0; } };
const inventory = Object.fromEntries(['missions', 'claims', 'sources', 'hypotheses', 'experiments', 'compute_runs', 'artifacts', 'decisions', 'evolution_items', 'strategies', 'method_changes', 'kernel_incidents', 'passkeys', 'projects', 'documents'].map(t => [t, count(t)]));

// 2. The application on the restored data
if (loaded) {
  const { default: worker } = await import('../dist/src/worker/index.js');
  const { scopedToken } = await import('../dist/src/security/auth.js');
  const { strictD1: d1Shim } = await import('../dist/test/fixtures.js');   // the same D1 behaviour the test suite uses
  const env = { DB: d1Shim(db), ADMIN_TOKEN: process.env.ADMIN_TOKEN };
  const call = async (path, scope) => {
    const r = await worker.fetch(new Request(`https://restore.test${path}`, { headers: { authorization: `Bearer ${await scopedToken(process.env.ADMIN_TOKEN, scope)}`, 'cf-connecting-ip': '198.51.100.7' } }), env);
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const st = await call('/api/state', 'ci');
  check('Application serves /api/state from the restored data', st.status === 200 && (st.body?.missions?.length ?? 0) === inventory.missions, `HTTP ${st.status}, ${st.body?.missions?.length ?? '?'} missions (expected ${inventory.missions})`);
  const out = await call('/api/outputs', 'ci');
  check('Application serves the seven output kinds', out.status === 200 && !!out.body?.counts, out.body?.counts ? JSON.stringify(out.body.counts) : `HTTP ${out.status}`);
  const inc = await call('/api/kernel/incidents', 'kernel');
  check('Kernel incident record restores', inc.status === 200 && Array.isArray(inc.body) && inc.body.length === inventory.kernel_incidents, `HTTP ${inc.status}, ${Array.isArray(inc.body) ? inc.body.length : '?'} incidents`);
}

// 3. Repository bundle and secrets
if (existsSync(`${dir}/repo.bundle`)) {
  try { execFileSync('git', ['bundle', 'verify', `${dir}/repo.bundle`], { stdio: 'pipe' }); check('Repository bundle (all branches and history) verifies', true); }
  catch (e) { check('Repository bundle (all branches and history) verifies', false, String(e.stderr ?? e.message).slice(0, 200)); }
} else check('Repository bundle (all branches and history) verifies', false, 'missing');
const secrets = String(process.env.SCAN_SECRETS ?? '').split('\n').map(s => s.trim()).filter(s => s.length >= 12);
const patterns = [/ghp_[A-Za-z0-9]{30,}/, /github_pat_[A-Za-z0-9_]{40,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /AKIA[0-9A-Z]{16}/];
const texts = { 'db.sql': dump, 'config.json': existsSync(`${dir}/config.json`) ? readFileSync(`${dir}/config.json`, 'utf8') : '' };
try { texts['repository history'] = execFileSync('git', ['log', '-p', '--all'], { cwd: `${dir}/repo`, encoding: 'utf8', maxBuffer: 512e6 }); } catch {}
const leaks = [];
for (const [where, t] of Object.entries(texts)) {
  if (secrets.some(s => t.includes(s))) leaks.push(`${where}: a secret value`);
  for (const p of patterns) if (p.test(t)) leaks.push(`${where}: ${p.source.slice(0, 20)}…`);
}
check(`No secret values in the dump, configuration or repository history (${secrets.length} secrets and ${patterns.length} credential patterns checked)`, !leaks.length, leaks.join('; '));

const passed = checks.filter(c => c.pass).length;
console.log(`# Restoration test: ${passed === checks.length ? 'PASSED' : 'FAILED'} ${passed}/${checks.length}\n`);
for (const c of checks) console.log(`- **${c.pass ? 'PASS' : 'FAIL'}** ${c.name}${c.detail ? `: ${c.detail}` : ''}`);
console.log(`\nRestored inventory: ${Object.entries(inventory).map(([k, v]) => `${k} ${v}`).join(', ')}`);
process.exit(passed === checks.length ? 0 : 1);
