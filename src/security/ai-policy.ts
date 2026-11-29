// Which AI provider may receive which kind of data. Protected path: only the owner changes this file.
//   public   - material that is already public or made up for the purpose (model benchmarks, public sources)
//   research - mission content: problems, hypotheses, unpublished inventions, experiment plans
//   code     - this repository's source code (kernel repairs and development patches)
// Secrets never go anywhere: every prompt to an external provider is redacted first (redact.ts), whatever its class.
export type DataClass = 'public' | 'research' | 'code';

export interface ProviderPolicy {
  allowed: DataClass[];
  terms: string;          // where the data terms were read
  note: string;
  approved_by_owner?: string;
}

export const PROVIDER_POLICY: Record<string, ProviderPolicy> = {
  // Runs inside the owner's own Cloudflare account.
  'workers-ai': { allowed: ['public', 'research', 'code'], terms: 'owner account', note: 'internal' },
  // Groq: "does not retain customer data for inference requests" by default; Zero Data Retention available.
  groq: { allowed: ['public', 'research', 'code'], terms: 'https://console.groq.com/docs/your-data', note: 'no inference data retained by default; Zero Data Retention recommended', approved_by_owner: '2026-11-28 (research and code)' },
  // Gemini free tier (Unpaid Services): content is used to improve Google products and human reviewers may read it;
  // the terms say not to submit confidential information. The owner approved source code on 2026-11-28 and all
  // research missions on 2026-11-29 (decision card, knowing these terms), so the engine is not stalled while the
  // other free providers are exhausted. Secrets are still redacted before anything is sent.
  gemini: { allowed: ['public', 'research', 'code'], terms: 'https://ai.google.dev/gemini-api/terms', note: 'free tier: Google may use content and humans may review it; owner accepted this for research and code', approved_by_owner: '2026-11-28 (code), 2026-11-29 (all research missions)' },
  // OpenRouter free models are served by many providers, some of which log prompts. Public material only.
  openrouter: { allowed: ['public'], terms: 'https://openrouter.ai/privacy', note: 'free models: public only' },
};

/** True when this provider family may receive this class of data. Unknown external providers: public only. */
export function mayReceive(family: string, cls: DataClass): boolean {
  const p = PROVIDER_POLICY[family];
  if (family === 'scripted' || family === 'replay') return true;
  return (p?.allowed ?? ['public']).includes(cls);
}
