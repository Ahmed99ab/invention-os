// Free AI providers beside Cloudflare Workers AI, and the kernel's permanent duty of finding and measuring their
// models. Each provider is used only through its free tier: no payment method is ever added, prices are 0, and a
// provider that answers "quota exhausted" cools down until its reset while the router switches to the next one.
// What each provider may receive is decided by the owner in src/security/ai-policy.ts.
import { openAICompatible, type ModelProvider } from './provider.js';
import type { ModelSpec, Tier } from './router.js';

export interface FreeProvider {
  id: string; baseUrl: string; keyEnv: string; signup: string;
  /** Requests per UTC day this system allows itself (below the provider's free limit). */
  dailyRequests: number;
  /** Which listed models are chat models available for free. */
  eligible: (m: any) => boolean;
  /** Used until the first benchmark has run. */
  seeds: { model: string; tier: Tier }[];
}

const NOT_CHAT = /whisper|tts|speech|audio|embed|image|imagen|veo|vision-preview|guard|moderation|playai|orpheus|aqa|live|learnlm|robotics|computer-use|compound|allam/i;

export const FREE_PROVIDERS: FreeProvider[] = [
  {
    id: 'groq', baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY', signup: 'https://console.groq.com/keys', dailyRequests: 900,
    eligible: m => !NOT_CHAT.test(String(m.id)) && m.active !== false,
    seeds: [{ model: 'llama-3.3-70b-versatile', tier: 'large' }, { model: 'llama-3.1-8b-instant', tier: 'small' }],
  },
  {
    id: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', keyEnv: 'GEMINI_API_KEY', signup: 'https://aistudio.google.com/apikey', dailyRequests: 200,
    eligible: m => /gemini/i.test(String(m.id)) && !NOT_CHAT.test(String(m.id)) && !/pro|exp|preview|tuning|thinking/i.test(String(m.id)),
    seeds: [{ model: 'gemini-2.5-flash', tier: 'large' }, { model: 'gemini-2.5-flash-lite', tier: 'medium' }],
  },
  {
    id: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', signup: 'https://openrouter.ai/settings/keys', dailyRequests: 45,
    // Only models whose listed price is zero and whose id is the ":free" variant.
    eligible: m => /:free$/.test(String(m.id)) && Number(m.pricing?.prompt ?? 1) === 0 && Number(m.pricing?.completion ?? 1) === 0 && !NOT_CHAT.test(String(m.id)),
    seeds: [],
  },
];

export interface CatalogEntry {
  provider: string; model: string; tier: Tier; eligible: boolean;
  scores: { reasoning: number; coding: number; format: number; reliability: number; latency_ms: number };
  composite: number; benchmarked_at: string; detail?: string[];
}

const clean = (m: string) => m.replace(/^models\//, '');
export const providerFor = (p: FreeProvider, key: string, model: string): ModelProvider =>
  openAICompatible({ baseUrl: p.baseUrl, apiKey: key, model: clean(model), price: [0, 0], name: p.id });

/** Model specs for every free provider whose key is configured: the benchmarked catalogue, or the seeds before it. */
export function freeSpecs(env: Record<string, unknown>, catalog: CatalogEntry[] = [], perProvider = 3): ModelSpec[] {
  const out: ModelSpec[] = [];
  for (const p of FREE_PROVIDERS) {
    const key = String(env[p.keyEnv] ?? ''); if (!key) continue;
    const measured = catalog.filter(c => c.provider === p.id);
    const list = measured.length
      ? measured.filter(c => c.eligible).sort((a, b) => b.composite - a.composite).slice(0, perProvider).map(c => ({ model: c.model, tier: c.tier }))
      : p.seeds;
    for (const m of list) out.push({ id: `${p.id}:${clean(m.model)}`, family: p.id, tier: m.tier, provider: providerFor(p, key, m.model) });
  }
  return out;
}

/** Lists a provider's models and keeps the free chat models. */
export async function discover(p: FreeProvider, key: string, fetchFn: typeof fetch = fetch): Promise<string[]> {
  const r = await fetchFn(`${p.baseUrl}/models`, { headers: { authorization: `Bearer ${key}` } });
  if (!r.ok) throw new Error(`${p.id} /models ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j: any = await r.json();
  return (j.data ?? j.models ?? []).filter(p.eligible).map((m: any) => clean(String(m.id ?? m.name)));
}

// ---- Benchmark: public, made-up tasks with answers that code can check (no confidential data is ever sent) ----
interface Task { kind: 'reasoning' | 'coding' | 'format'; prompt: string; check: (text: string) => boolean }
const lastNumber = (t: string) => { const m = t.replace(/,/g, '').match(/-?\d+(\.\d+)?/g); return m ? Number(m[m.length - 1]) : NaN; };
const jsonIn = (t: string) => { try { return JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch { return null; } };
export const BENCHMARK: Task[] = [
  { kind: 'reasoning', prompt: 'A shop sells pens at 3 for 7 riyals. Ahmed buys 18 pens and pays with a 50 riyal note. How much change does he get? End with the number only on the last line.', check: t => lastNumber(t) === 8 },
  { kind: 'reasoning', prompt: 'Five people each shake hands once with every other person. Then two more people arrive and each shakes hands once with everyone already there and with each other. How many handshakes happened in total? End with the number only on the last line.', check: t => lastNumber(t) === 21 },
  { kind: 'reasoning', prompt: 'If all blickets are daxes, and no daxes are wugs, and Tom is a wug, can Tom be a blicket? Answer YES or NO on the last line.', check: t => /\bno\b/i.test(t.trim().split('\n').pop() ?? '') },
  { kind: 'coding', prompt: 'What does this JavaScript print?\nconst a=[3,1,2];const b=a.map(x=>x*2).filter(x=>x>2).reduce((s,x)=>s+x,0);console.log(b+a.length)\nEnd with the printed value only on the last line.', check: t => lastNumber(t) === 13 },
  { kind: 'coding', prompt: 'Write one JavaScript regular expression (pattern only, no slashes, no flags, no explanation, on a single line) that matches a full string of exactly 3 digits, a hyphen, then exactly 4 lowercase letters, like 123-abcd.', check: t => { const line = (t.trim().split('\n').map(l => l.replace(/^`+|`+$/g, '').trim()).filter(Boolean).pop() ?? '').replace(/^\/|\/[a-z]*$/g, ''); try { const r = new RegExp(line.startsWith('^') ? line : `^(?:${line})$`); return r.test('123-abcd') && r.test('905-zzzz') && !r.test('12-abcd') && !r.test('123-abcde') && !r.test('123-ABCD') && !r.test('x123-abcd'); } catch { return false; } } },
  { kind: 'coding', prompt: 'In Python, what is the value of len({x % 4 for x in range(10)}) + sum(range(4))? End with the number only on the last line.', check: t => lastNumber(t) === 10 },
  { kind: 'format', prompt: 'Return only JSON, no prose: {"city": "Riyadh", "items": [three integers that add up to 10], "ok": true}', check: t => { const j = jsonIn(t); return !!j && j.city === 'Riyadh' && j.ok === true && Array.isArray(j.items) && j.items.length === 3 && j.items.every(Number.isInteger) && j.items.reduce((a: number, b: number) => a + b, 0) === 10; } },
];

/** Runs the benchmark on one model. Sequential and small, so it stays inside free rate limits. */
export async function benchmarkModel(provider: ModelProvider, providerId: string, tierHint?: Tier): Promise<CatalogEntry> {
  const by: Record<string, { ok: number; n: number }> = { reasoning: { ok: 0, n: 0 }, coding: { ok: 0, n: 0 }, format: { ok: 0, n: 0 } };
  let answered = 0, ms = 0; const detail: string[] = [];
  for (const t of BENCHMARK) {
    by[t.kind].n++;
    const t0 = Date.now();
    try {
      const r = await provider.chat({ system: 'Answer carefully and follow the requested output format exactly.', user: t.prompt, maxTokens: 700, temperature: 0 });
      ms += Date.now() - t0; answered++;
      const ok = t.check(r.text); if (ok) by[t.kind].ok++;
      detail.push(`${t.kind}: ${ok ? 'right' : 'wrong'} (${Date.now() - t0} ms)`);
    } catch (e) {
      detail.push(`${t.kind}: error ${(e as Error).message.slice(0, 120)}`);
      if (/429|quota|rate/i.test((e as Error).message) && answered === 0) throw e;   // out of free quota: try another day
    }
  }
  const s = (k: string) => by[k].ok / by[k].n;
  const reliability = answered / BENCHMARK.length, latency = answered ? Math.round(ms / answered) : 0;
  const speed = answered ? Math.max(0, Math.min(1, 1 - (latency - 1000) / 14000)) : 0;
  const composite = Math.round((0.4 * s('reasoning') + 0.3 * s('coding') + 0.15 * s('format') + 0.1 * reliability + 0.05 * speed) * 1000) / 1000;
  const tier: Tier = composite >= 0.85 ? 'large' : composite >= 0.65 ? 'medium' : 'small';
  return {
    provider: providerId, model: provider.model, tier: tierHint && tierHint === 'reasoning' && composite >= 0.85 ? 'reasoning' : tier, eligible: composite >= 0.5 && reliability >= 0.7,
    scores: { reasoning: s('reasoning'), coding: s('coding'), format: s('format'), reliability, latency_ms: latency }, composite, benchmarked_at: new Date().toISOString(), detail,
  };
}
