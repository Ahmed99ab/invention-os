// Pulls approved prototype experiments from the deployed engine, runs each one, and reports the result.
// Run on a schedule by .github/workflows/prototypes.yml, or locally: ENGINE_URL=... ENGINE_TOKEN=... npm run prototypes
import { runPrototype } from '../src/runner/prototype.js';

const base = process.env.ENGINE_URL, token = process.env.ENGINE_TOKEN;
if (!base || !token) { console.error('ENGINE_URL and ENGINE_TOKEN are required'); process.exit(1); }
const h: Record<string, string> = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
  ...(process.env.CF_ACCESS_CLIENT_ID ? { 'CF-Access-Client-Id': process.env.CF_ACCESS_CLIENT_ID, 'CF-Access-Client-Secret': process.env.CF_ACCESS_CLIENT_SECRET ?? '' } : {}) };
const response = await (await fetch(`${base}/api/experiments/ready`, { headers: h }));
const ready = await response.json();
if (!Array.isArray(ready)) {
  console.error('API response is not an array');
  process.exit(1);
}
console.log(`${ready.length} approved prototype(s) to run`);
for (const ex of ready) {
  const r = await runPrototype(ex.code);
  console.log(ex.id, r.passed ? 'PASSED' : 'FAILED', r.metric_value, r.result);
  await fetch(`${base}/api/experiments/${ex.id}/result`, {
    method: 'POST', headers: h,
    body: JSON.stringify({ passed: r.passed, metric_value: r.metric_value, result: r.result, source_url: process.env.RUN_URL ?? `runner:${ex.id}` }),
  });
}
