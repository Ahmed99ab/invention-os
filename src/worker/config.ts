// Builds providers from environment. Defaults to Cloudflare Workers AI (free daily allocation).
import { anthropic, openAICompatible, workersAI, type ModelProvider } from '../models/provider.js';
import type { Role } from '../engine/supervisor.js';

export interface Env {
  DB: D1Database;
  AI?: Ai;
  ADMIN_TOKEN: string;
  WORKERS_AI_MODEL?: string;
  ANTHROPIC_API_KEY?: string; ANTHROPIC_MODEL?: string; ANTHROPIC_PRICE?: string;        // "in,out" USD per 1M tokens
  OPENAI_BASE_URL?: string; OPENAI_API_KEY?: string; OPENAI_MODEL?: string; OPENAI_PRICE?: string;
  DEFAULT_PROVIDER?: 'workers-ai' | 'anthropic' | 'openai';
  ROLE_ROUTES?: string;                 // JSON: {"devils_advocate":"anthropic", ...}
  GITHUB_TOKEN?: string;
  OWNER_TELEGRAM_BOT_TOKEN?: string; OWNER_CHAT_ID?: string;   // notifications to the owner only
}

const price = (s?: string): [number, number] => {
  const [a, b] = (s ?? '').split(',').map(Number);
  // Unknown price is treated as paid so the zero budget blocks it.
  return Number.isFinite(a) && Number.isFinite(b) ? [a, b] : [1, 1];
};

export function providersFromEnv(env: Env): Partial<Record<Role | 'default', ModelProvider>> {
  const pool: Record<string, ModelProvider> = {};
  if (env.AI) pool['workers-ai'] = workersAI(env.AI, env.WORKERS_AI_MODEL);
  if (env.ANTHROPIC_API_KEY && env.ANTHROPIC_MODEL) pool.anthropic = anthropic({ apiKey: env.ANTHROPIC_API_KEY, model: env.ANTHROPIC_MODEL, price: price(env.ANTHROPIC_PRICE) });
  if (env.OPENAI_BASE_URL && env.OPENAI_API_KEY && env.OPENAI_MODEL) pool.openai = openAICompatible({ baseUrl: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL, price: price(env.OPENAI_PRICE), name: 'openai' });
  const out: Partial<Record<Role | 'default', ModelProvider>> = {};
  const def = pool[env.DEFAULT_PROVIDER ?? 'workers-ai'] ?? Object.values(pool)[0];
  if (def) out.default = def;
  const routes: Record<string, string> = env.ROLE_ROUTES ? JSON.parse(env.ROLE_ROUTES) : {};
  for (const [role, name] of Object.entries(routes)) if (pool[name]) out[role as Role] = pool[name];
  return out;
}
