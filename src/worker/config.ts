// Builds the model pool from environment. Default: several Cloudflare Workers AI models (free daily
// allocation, one shared quota family). Extra models (free API tiers, or paid ones you approve) are
// added with MODEL_POOL. Unknown prices are treated as paid, so the zero budget blocks them.
import { anthropic, openAICompatible, workersAI, workersAIRest, type ModelProvider } from '../models/provider.js';
import { ModelPool, type ModelSpec, type Tier } from '../models/router.js';
import { freeSpecs, type CatalogEntry } from '../models/free.js';
import type { Store } from '../store/store.js';
import type { Role } from '../engine/supervisor.js';

export interface Env {
  DB: D1Database;
  PAUSED?: string;   // "1": owner pause, all work stopped
  TICKER?: DurableObjectNamespace;
  AI?: Ai;
  ADMIN_TOKEN: string;
  /** JSON list overriding the default Workers AI models: [{"id","model","tier"}] */
  WORKERS_AI_MODELS?: string;
  /** JSON list of extra models: [{"id","kind":"openai"|"anthropic","model","baseUrl"?,"keyEnv","price":[in,out],"tier","family"?}] */
  MODEL_POOL?: string;
  GITHUB_TOKEN?: string;
  PATENTSVIEW_API_KEY?: string;
  ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; OWNER_EMAIL?: string;  // Cloudflare Access (owner-only gate)                                // free USPTO PatentsView key; enables prior-art checks
  OWNER_TELEGRAM_BOT_TOKEN?: string; OWNER_CHAT_ID?: string;   // notifications to the owner only
  [key: string]: unknown;                                      // API keys named by MODEL_POOL[].keyEnv
}

/** Default Workers AI line-up. Model ids can be retired by Cloudflare; a missing model is skipped automatically. */
export const DEFAULT_WORKERS_AI: { id: string; model: string; tier: Tier }[] = [
  // @cf/qwen/qwq-32b (reasoning) was retired by Cloudflare on 2026-11-20. No reasoning model is pinned here: the
  // evolution engine evaluates catalogue models and adopts one for that tier on evidence; until then roles fall
  // back to the large model.
  { id: 'wai-llama-3.3-70b', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', tier: 'large' },
  { id: 'wai-mistral-small-3.1', model: '@cf/mistralai/mistral-small-3.1-24b-instruct', tier: 'medium' },
  { id: 'wai-llama-3.1-8b', model: '@cf/meta/llama-3.1-8b-instruct-fast', tier: 'small' },
];

/** The Workers AI line-up after models adopted by the evolution engine (each replaces one model of its tier, or adds one). */
export function workersAiList(env: Record<string, unknown>, adopted: { id: string; model: string; tier: Tier; replaces?: string | null }[] = []) {
  let list: { id: string; model: string; tier: Tier }[] = env.WORKERS_AI_MODELS ? JSON.parse(String(env.WORKERS_AI_MODELS)) : [...DEFAULT_WORKERS_AI];
  for (const a of adopted) {
    list = list.filter(x => x.id !== a.replaces && x.model !== a.model);
    list.push({ id: a.id, model: a.model, tier: a.tier });
  }
  return list;
}

export function modelSpecsFromEnv(env: Record<string, unknown>, adopted: Parameters<typeof workersAiList>[1] = [], catalog: CatalogEntry[] = []): ModelSpec[] {
  const specs: ModelSpec[] = [];
  const ai = env.AI as Ai | undefined;
  if (ai) {
    const list = workersAiList(env, adopted);
    for (const w of list) specs.push({ id: w.id, family: 'workers-ai', tier: w.tier, provider: workersAI(ai, w.model) });
  } else if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) {
    const list = workersAiList(env, adopted);
    for (const w of list) specs.push({ id: w.id, family: 'workers-ai', tier: w.tier, provider: workersAIRest({ accountId: String(env.CLOUDFLARE_ACCOUNT_ID), apiToken: String(env.CLOUDFLARE_API_TOKEN), model: w.model }) });
  }
  // Free providers (Groq, Gemini, OpenRouter) whose key is set: their benchmarked models, price 0.
  specs.push(...freeSpecs(env, catalog));
  const extra: any[] = env.MODEL_POOL ? JSON.parse(String(env.MODEL_POOL)) : [];
  for (const x of extra) {
    const key = String(env[x.keyEnv] ?? '');
    if (!key) continue;
    const price: [number, number] = Array.isArray(x.price) && x.price.length === 2 ? x.price : [1, 1];
    let p: ModelProvider;
    if (x.kind === 'anthropic') p = anthropic({ apiKey: key, model: x.model, price });
    else p = openAICompatible({ baseUrl: x.baseUrl, apiKey: key, model: x.model, price, name: x.id });
    specs.push({ id: x.id, family: x.family ?? x.id, tier: x.tier ?? 'large', provider: p });
  }
  // Simple single-model variables, kept for local runs.
  if (env.OPENAI_BASE_URL && env.OPENAI_API_KEY && env.OPENAI_MODEL) {
    const [a, b] = String(env.OPENAI_PRICE ?? '').split(',').map(Number);
    specs.push({ id: 'openai-env', family: 'openai-env', tier: 'large', provider: openAICompatible({ baseUrl: String(env.OPENAI_BASE_URL), apiKey: String(env.OPENAI_API_KEY), model: String(env.OPENAI_MODEL), price: Number.isFinite(a) && Number.isFinite(b) ? [a, b] : [1, 1], name: 'openai-env' }) });
  }
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_MODEL) {
    const [a, b] = String(env.ANTHROPIC_PRICE ?? '').split(',').map(Number);
    specs.push({ id: 'anthropic-env', family: 'anthropic', tier: 'reasoning', provider: anthropic({ apiKey: String(env.ANTHROPIC_API_KEY), model: String(env.ANTHROPIC_MODEL), price: Number.isFinite(a) && Number.isFinite(b) ? [a, b] : [1, 1] }) });
  }
  return specs;
}

export function poolFromEnv(env: Record<string, unknown>, store: Store, adopted: Parameters<typeof workersAiList>[1] = [], catalog: CatalogEntry[] = []) { return new ModelPool(modelSpecsFromEnv(env, adopted, catalog), store); }

/** Back-compat for scripts: first available model as the default provider. */
export function providersFromEnv(env: Record<string, unknown>): Partial<Record<Role | 'default', ModelProvider>> {
  const specs = modelSpecsFromEnv(env);
  return specs.length ? { default: specs[0].provider } : {};
}
