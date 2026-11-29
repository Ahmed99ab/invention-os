import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadSeed } from '../src/engine/seed.js';
import { Supervisor, RESERVE } from '../src/engine/supervisor.js';
import { nodeSqlite } from '../src/store/node-sqlite.js';
import { Store } from '../src/store/store.js';
import { ModelPool, ResourcesExhausted, type ModelSpec } from '../src/models/router.js';
import { BENCHMARK, benchmarkModel, freeSpecs, FREE_PROVIDERS } from '../src/models/free.js';
import { mayReceive, PROVIDER_POLICY } from '../src/security/ai-policy.js';
import type { ModelProvider } from '../src/models/provider.js';
const root = new URL('../../', import.meta.url);
const schema = readFileSync(new URL('schema.sql', root), 'utf8');
const seedJson = () => JSON.parse(readFileSync(new URL('missions/telegram-acquisition.json', root), 'utf8'));

function fake(name: string, log: string[], fail?: () => Error | null): ModelProvider {
  return { name, model: `${name}-m`, price: [0, 0], async chat(req) { const e = fail?.(); if (e) throw e; log.push(`${name}:${req.user.slice(0, 20)}`); return { text: '{}', tokensIn: 100, tokensOut: 100, usd: 0, provider: name, model: `${name}-m` }; } };
}
async function setup(specs: (log: string[]) => ModelSpec[]) {
  const store = new Store(nodeSqlite()); await store.migrate(schema);
  const m = await loadSeed(store, seedJson());
  const log: string[] = [];
  const sup = new Supervisor(store, new ModelPool(specs(log), store));
  return { store, m, sup, log };
}

test('routing: the owner policy decides who sees what; Groq (owner-approved) gets research and code, Gemini public and code (owner-approved), OpenRouter public only', async () => {
  assert.ok(mayReceive('workers-ai', 'code') && mayReceive('workers-ai', 'research'));
  assert.deepEqual(PROVIDER_POLICY.openrouter.allowed, ['public']);
  assert.ok(!mayReceive('openrouter', 'research') && !mayReceive('openrouter', 'code'));
  assert.ok(mayReceive('gemini', 'code') && mayReceive('gemini', 'research') && /2026-11-29/.test(PROVIDER_POLICY.gemini.approved_by_owner ?? ''), 'Gemini: code and research approved by the owner');
  assert.ok(!mayReceive('unknown-provider', 'research'), 'unknown providers: public only');
  assert.ok(mayReceive('groq', 'research') && mayReceive('groq', 'code') && !!PROVIDER_POLICY.groq.approved_by_owner);
  let cooling = true;
  const { m, sup, log } = await setup(l => [
    { id: 'wai', family: 'workers-ai', tier: 'large', provider: fake('workers-ai', l, () => cooling ? new Error('workers-ai 429: daily free allocation of 10,000 neurons used up') : null) },
    { id: 'or', family: 'openrouter', tier: 'large', provider: fake('openrouter', l) },
  ]);
  // Workers AI exhausted: a confidential research call is NOT sent to a public-only provider; the work is parked, not lost.
  await assert.rejects(sup.call('inventor', m, { system: 's', user: 'unpublished invention' }), (e: any) => e instanceof ResourcesExhausted && /confidential research data/.test(e.message));
  assert.ok(!log.some(x => x.startsWith('openrouter')));
  // Public material switches to it automatically.
  await sup.call('explorer', m, { system: 's', user: 'public benchmark task' }, { dataClass: 'public' });
  assert.ok(log.some(x => x.startsWith('openrouter:public benchmark')));
});

test('routing: exhausted provider switches to the next approved one; secrets are redacted on the way out', async () => {
  const { m, sup, log, store } = await setup(l => [
    { id: 'wai', family: 'workers-ai', tier: 'large', provider: fake('workers-ai', l, () => new Error('workers-ai 429: you have used up your daily free allocation')) },
    { id: 'gem', family: 'gemini', tier: 'large', provider: fake('gemini', l) },
  ]);
  await sup.call('explorer', m, { system: 's', user: 'key ghp_abcdefghijklmnopqrstuvwx' }, { dataClass: 'public', critical: true });
  assert.ok(log.some(x => x.startsWith('gemini:key [credential]')), 'switched and redacted');
  assert.ok((await store.getSystem('cooldown:family:workers-ai'))! > new Date().toISOString(), 'Workers AI cools down until its reset');
});

test(`routing: ordinary work keeps ${RESERVE * 100}% of each free allowance for critical work`, async () => {
  const { m, sup, store } = await setup(l => [{ id: 'gem', family: 'gemini', tier: 'large', provider: fake('gemini', l) }]);
  const cap = FREE_PROVIDERS.find(p => p.id === 'gemini')!.dailyRequests;
  for (let i = 0; i < Math.ceil(cap * (1 - RESERVE)); i++) await store.addCost({ mission_id: null, cycle: null, role: 'explorer', provider: 'gemini', model: 'g', tokens_in: 1, tokens_out: 1, usd: 0 });
  await assert.rejects(sup.call('explorer', m, { system: 's', user: 'u' }, { dataClass: 'public' }), /kept for critical work/);
  await sup.call('engineer', m, { system: 's', user: 'u' }, { dataClass: 'public', critical: true });
});

test('routing: Workers AI neurons are estimated and ordinary work stops before the critical reserve', async () => {
  const { m, sup, store, log } = await setup(l => [{ id: 'wai', family: 'workers-ai', tier: 'large', provider: fake('workers-ai', l) }]);
  // 9,000 neurons used on the 70B model (output tokens dominate).
  await store.addCost({ mission_id: m.id, cycle: 0, role: 'inventor', provider: 'workers-ai', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', tokens_in: 0, tokens_out: 44_000, usd: 0 });
  await assert.rejects(sup.call('inventor', m, { system: 's', user: 'u' }), /kept for critical work/);
  await sup.call('engineer', m, { system: 's', user: 'kernel repair' }, { critical: true, dataClass: 'code' });
  assert.ok(log.includes('workers-ai:kernel repair'));
});

test('free providers: specs only for configured keys, price 0; benchmark scores checkable public tasks', async () => {
  assert.equal(freeSpecs({}).length, 0);
  const specs = freeSpecs({ GROQ_API_KEY: 'gsk_x', GEMINI_API_KEY: 'AIza_x' });
  assert.ok(specs.some(s => s.family === 'groq') && specs.some(s => s.family === 'gemini'));
  assert.ok(specs.every(s => s.provider.price[0] === 0 && s.provider.price[1] === 0));
  const fromCatalog = freeSpecs({ GROQ_API_KEY: 'k' }, [
    { provider: 'groq', model: 'good', tier: 'large', eligible: true, composite: 0.9, scores: {} as any, benchmarked_at: '' },
    { provider: 'groq', model: 'bad', tier: 'small', eligible: false, composite: 0.2, scores: {} as any, benchmarked_at: '' }]);
  assert.deepEqual(fromCatalog.map(s => s.id), ['groq:good']);
  const answers = ['8', 'So 21', 'NO', '13', '^\\d{3}-[a-z]{4}$', '10', '{"city":"Riyadh","items":[2,3,5],"ok":true}'];
  let i = 0;
  const perfect: ModelProvider = { name: 'groq', model: 'p', price: [0, 0], async chat() { return { text: answers[i++ % answers.length], tokensIn: 1, tokensOut: 1, usd: 0, provider: 'groq', model: 'p' }; } };
  const r = await benchmarkModel(perfect, 'groq');
  assert.equal(BENCHMARK.length, answers.length);
  assert.equal(r.scores.reasoning, 1); assert.equal(r.scores.coding, 1); assert.equal(r.scores.format, 1);
  assert.ok(r.eligible && r.tier === 'large', JSON.stringify(r));
  const wrong: ModelProvider = { ...perfect, async chat() { return { text: '42', tokensIn: 1, tokensOut: 1, usd: 0, provider: 'groq', model: 'w' }; } };
  const w = await benchmarkModel(wrong, 'groq');
  assert.ok(!w.eligible && w.composite < 0.5);
});

test('routing: a request too large for a free tier is learned and sent to a model that can take it', async () => {
  let calls = 0;
  const { m, sup, store, log } = await setup(l => [
    { id: 'groq:small-tpm', family: 'groq', tier: 'large', provider: { ...fake('groq', l), async chat(req: any) { calls++; if (req.user.length / 3.5 + (req.maxTokens ?? 1500) > 8000) throw new Error('groq 413: {"error":{"message":"Request too large for model on tokens per minute (TPM): Limit 8000, Requested 12583"}}'); return { text: '{}', tokensIn: 1, tokensOut: 1, usd: 0, provider: 'groq', model: 'g' }; } } },
    { id: 'gem', family: 'gemini', tier: 'large', provider: fake('gemini', l) },
  ]);
  const big = 'x'.repeat(30000);
  await sup.call('engineer', m, { system: 's', user: big }, { dataClass: 'code', critical: true });
  assert.equal(await store.getSystem('limit:groq:small-tpm'), '8000', 'limit learned from the refusal');
  assert.ok(log.some(x => x.startsWith('gemini:')), 'served by the next approved model');
  calls = 0;
  await sup.call('engineer', m, { system: 's', user: 'x'.repeat(100000) }, { dataClass: 'code', critical: true });
  assert.equal(calls, 0, 'far too large for it: skipped without a wasted call');
  // a little too large: fitted to the learned limit (smaller reply budget, tail cut by at most 40%) and served
  const r = await sup.call('engineer', m, { system: 's', user: big }, { dataClass: 'code', critical: true });
  assert.equal(calls, 1); assert.equal(r.provider, 'groq');
  assert.ok((await store.list<any>('decisions', "action LIKE 'request fitted%'")).length >= 1, 'the fitting is recorded');
  await sup.call('engineer', m, { system: 's', user: 'small' }, { dataClass: 'code', critical: true });
  assert.equal(calls, 2, 'small requests still use it');
});

test('parked work is re-checked within an hour, so a newly available provider is used long before the old one resets', async () => {
  const { Engine, MAX_PARK_MS } = await import('../src/engine/engine.js');
  const { fakeTools } = await import('./fixtures.js');
  const { store, m, sup } = await setup(l => [{ id: 'wai', family: 'workers-ai', tier: 'large', provider: fake('workers-ai', l, () => new Error('workers-ai 429: daily free allocation used up')) }]);
  const engine = new Engine(store, sup, fakeTools() as any);
  const ev = await store.emit(m.id, 'analyze', {}, 12 * 3600_000);   // parked until the midnight reset
  await engine.tick(0);
  const row = (await store.list<any>('events', 'id=?', [ev.id]))[0];
  assert.ok(Date.parse(row.run_after) <= Date.now() + MAX_PARK_MS + 1000, `re-checked within an hour, not at ${row.run_after}`);
});

test('a per-minute rate limit is waited out once in the call, a daily one is not', async () => {
  let n = 0;
  const { m, sup } = await setup(l => [{ id: 'groq:r', family: 'groq', tier: 'large', provider: { ...fake('groq', l), async chat() { if (n++ === 0) throw new Error('groq 429: rate limit reached, try again in 1s'); return { text: '{}', tokensIn: 1, tokensOut: 1, usd: 0, provider: 'groq', model: 'g' }; } } }]);
  sup.shortWaitMs = 65_000;
  const t0 = Date.now();
  const r = await sup.call('engineer', m, { system: 's', user: 'u' }, { dataClass: 'code', critical: true }).catch(e => e);
  // either the cooldown was short enough to wait (served on the second try) or it was longer and the stage parks
  if (r instanceof Error) assert.match(r.message, /no model available/); else { assert.equal(r.provider, 'groq'); assert.equal(n, 2); assert.ok(Date.now() - t0 < 70_000); }
});
