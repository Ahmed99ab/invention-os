// Load a mission definition (JSON) with its starting claims. Seed claims are never trusted:
// unless a claim already carries a quote from a fetched source it enters as an 'assumption'
// with the URL where the research stage will verify it.
import type { Store } from '../store/store.js';
import type { Claim, Mission } from '../types.js';

export interface MissionSeed {
  mission: Omit<Mission, 'id' | 'created_at' | 'updated_at' | 'cycle' | 'status' | 'projects'> & { id?: string; projects?: Mission['projects'] };
  claims?: (Pick<Claim, 'text' | 'capability' | 'effect' | 'verify_url'> & { status?: Claim['status'] })[];
  gaps?: { question: string; capability?: string | null }[];
}

export async function loadSeed(store: Store, seed: MissionSeed) {
  const m = await store.createMission(seed.mission);
  for (const c of seed.claims ?? []) {
    const status = c.status === 'verified' ? 'assumption' : (c.status ?? 'assumption'); // verification is earned, not declared
    const src = c.verify_url ? await store.addSource({ mission_id: m.id, url: c.verify_url, title: null, kind: 'seed', content_hash: null, excerpt: null }) : null;
    await store.addClaim({ mission_id: m.id, text: c.text, status, capability: c.capability, effect: c.effect, quote: null, source_ids: src ? [src.id] : [], verify_url: c.verify_url });
  }
  for (const g of seed.gaps ?? []) await store.openGap(m.id, g.question, g.capability ?? null, 0);
  await store.decide(m.id, 0, 'human', 'mission created', m.title);
  return m;
}
