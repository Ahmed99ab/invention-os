// Kernel duty, every day: discover the free models of every configured provider and benchmark the ones that are new
// or were last measured more than a week ago. The engine runs the calls (keys never leave Cloudflare); this script
// only asks for them and prints the result. Env: ENGINE_URL, ENGINE_TOKEN, CF_ACCESS_CLIENT_ID/SECRET.
const H = { authorization: `Bearer ${process.env.ENGINE_TOKEN}`, 'content-type': 'application/json', ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET } : {}) };
const call = async (body) => { const r = await fetch(`${process.env.ENGINE_URL}/api/kernel/models`, { method: body ? 'POST' : 'GET', headers: H, ...(body ? { body: JSON.stringify(body) } : {}) }); const t = await r.text(); try { return JSON.parse(t); } catch { throw new Error(`HTTP ${r.status}: ${t.slice(0, 200)}`); } };
const d = await call({ action: 'discover' });
console.log('### Free AI models\n');
for (const p of d.providers ?? []) {
  if (!p.configured) { console.log(`- ${p.provider}: not configured (key: ${p.signup})`); continue; }
  if (p.error) { console.log(`- ${p.provider}: ${p.error}`); continue; }
  console.log(`- ${p.provider}: ${p.listed} free chat models listed, may receive: ${p.policy.join(', ')}; benchmarking ${p.due.length}: ${p.due.join(', ') || 'none due'}`);
  for (const m of p.due) {
    const r = await call({ action: 'benchmark', provider: p.provider, model: m }).catch(e => ({ error: e.message }));
    console.log(r.composite !== undefined ? `  - ${m}: score ${r.composite} (reasoning ${r.scores.reasoning.toFixed(2)}, coding ${r.scores.coding.toFixed(2)}, format ${r.scores.format.toFixed(2)}, reliability ${r.scores.reliability.toFixed(2)}, ${r.scores.latency_ms} ms) tier ${r.tier}${r.eligible ? '' : ', not eligible'}` : `  - ${m}: ${r.deferred ?? r.error}`);
  }
}
const s = await call();
console.log('\nRouting now (first choices per role):');
for (const [role, ids] of Object.entries(s.routes?.by_role ?? {})) console.log(`- ${role}: ${ids.join(' > ')}`);
console.log(`\nCooling down: ${JSON.stringify(s.routes?.cooling ?? {})}`);
