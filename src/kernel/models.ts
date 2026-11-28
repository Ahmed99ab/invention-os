// The kernel's permanent duty: discover the free models each configured provider offers, benchmark them on public
// checkable tasks, and keep the catalogue the router uses. Runs from the kernel's daily evolve run (kernel.yml).
import type { Store } from '../store/store.js';
import { FREE_PROVIDERS, benchmarkModel, discover, providerFor, type CatalogEntry } from '../models/free.js';
import { PROVIDER_POLICY } from '../security/ai-policy.js';
import { now } from '../util.js';

const KEY = 'models:catalog';
export async function catalog(store: Store): Promise<CatalogEntry[]> { try { return JSON.parse((await store.getSystem(KEY)) ?? '[]'); } catch { return []; } }

/** Which providers are configured, what they list, and which models are due for a (re)benchmark. */
export async function discoverModels(store: Store, env: Record<string, unknown>, fetchFn: typeof fetch = fetch) {
  const cat = await catalog(store);
  const out: any[] = [];
  for (const p of FREE_PROVIDERS) {
    const key = String(env[p.keyEnv] ?? '');
    if (!key) { out.push({ provider: p.id, configured: false, signup: p.signup }); continue; }
    try {
      const models = await discover(p, key, fetchFn);
      const week = Date.now() - 7 * 86400_000;
      const due = models.filter(m => { const c = cat.find(x => x.provider === p.id && x.model === m); return !c || Date.parse(c.benchmarked_at) < week; });
      // New models first; at most four per provider per day keeps the benchmark inside free rate limits.
      due.sort((a, b) => Number(!!cat.find(x => x.model === a)) - Number(!!cat.find(x => x.model === b)));
      out.push({ provider: p.id, configured: true, listed: models.length, models, due: due.slice(0, 4), policy: PROVIDER_POLICY[p.id]?.allowed ?? ['public'] });
    } catch (e) { out.push({ provider: p.id, configured: true, error: (e as Error).message.slice(0, 200) }); }
  }
  return { providers: out };
}

/** Benchmarks one model and stores the result. The tasks are public and made up: no confidential data is sent. */
export async function benchmarkOne(store: Store, env: Record<string, unknown>, providerId: string, model: string) {
  const p = FREE_PROVIDERS.find(x => x.id === providerId); if (!p) return { error: `unknown provider ${providerId}` };
  const key = String(env[p.keyEnv] ?? ''); if (!key) return { error: `${providerId} is not configured` };
  const prov = providerFor(p, key, model);
  const metered = { ...prov, chat: async (r: any) => { const res = await prov.chat(r); await store.addCost({ mission_id: null, cycle: null, role: 'kernel:benchmark', provider: res.provider, model: res.model, tokens_in: res.tokensIn, tokens_out: res.tokensOut, usd: 0 }); return res; } };
  let entry: CatalogEntry;
  try { entry = await benchmarkModel(metered, p.id); }
  catch (e) { return { provider: providerId, model, deferred: `free quota or rate limit: ${(e as Error).message.slice(0, 160)}` }; }
  const cat = (await catalog(store)).filter(c => !(c.provider === providerId && c.model === entry.model));
  cat.push(entry);
  await store.setSystem(KEY, JSON.stringify(cat.slice(-120)));
  await store.insert('audit', { id: `aud_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, actor: 'kernel', action: `model benchmarked: ${entry.composite}${entry.eligible ? '' : ' (not eligible)'}`, target: `${providerId}:${entry.model}`, detail: entry.scores, created_at: now() } as any);
  return entry;
}
