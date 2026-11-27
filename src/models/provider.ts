// Interchangeable model providers. Every call is metered and passes the Supervisor's budget gate.
export interface ChatRequest { system: string; user: string; maxTokens?: number; temperature?: number }
export interface ChatResponse { text: string; tokensIn: number; tokensOut: number; usd: number; provider: string; model: string }
export interface ModelProvider {
  name: string;
  model: string;
  /** USD per million tokens [in, out]. 0 for free tiers; the Supervisor trusts this number, so set it honestly. */
  price: [number, number];
  chat(req: ChatRequest): Promise<ChatResponse>;
}

const cost = (p: [number, number], i: number, o: number) => (i * p[0] + o * p[1]) / 1e6;
const est = (s: string) => Math.ceil(s.length / 4);

/** Cloudflare Workers AI through the `AI` binding. Free daily allocation; price set to 0 by default. */
export function workersAI(ai: Ai, model = '@cf/meta/llama-3.3-70b-instruct-fp8-fast', price: [number, number] = [0, 0]): ModelProvider {
  return {
    name: 'workers-ai', model, price,
    async chat(req) {
      const r: any = await ai.run(model as any, {
        messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }],
        max_tokens: req.maxTokens ?? 1500, temperature: req.temperature ?? 0.7,
      } as any);
      const text = replyText(r);
      const ti = r?.usage?.prompt_tokens ?? est(req.system + req.user), to = r?.usage?.completion_tokens ?? est(text);
      return { text, tokensIn: ti, tokensOut: to, usd: cost(price, ti, to), provider: 'workers-ai', model };
    },
  };
}

/** Cloudflare Workers AI over its REST API (same free allocation), for runs outside a Worker such as GitHub Actions. */
export function workersAIRest(opts: { accountId: string; apiToken: string; model: string; price?: [number, number] }): ModelProvider {
  const price = opts.price ?? [0, 0];
  return {
    name: 'workers-ai', model: opts.model, price,
    async chat(req) {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${opts.accountId}/ai/run/${opts.model}`, {
        method: 'POST', headers: { authorization: `Bearer ${opts.apiToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }], max_tokens: req.maxTokens ?? 1500, temperature: req.temperature ?? 0.7 }),
      });
      const j: any = await res.json().catch(() => ({}));
      if (!res.ok || j.success === false) throw new Error(`workers-ai ${res.status}: ${JSON.stringify(j.errors ?? j).slice(0, 300)}`);
      const r = j.result ?? {};
      const text = replyText(r);
      const ti = r.usage?.prompt_tokens ?? est(req.system + req.user), to = r.usage?.completion_tokens ?? est(text);
      return { text, tokensIn: ti, tokensOut: to, usd: cost(price, ti, to), provider: 'workers-ai', model: opts.model };
    },
  };
}

/** Any OpenAI-compatible endpoint (OpenRouter, Groq, Gemini's compatible endpoint, local Ollama, ...). */
export function openAICompatible(opts: { baseUrl: string; apiKey: string; model: string; price: [number, number]; name?: string }): ModelProvider {
  return {
    name: opts.name ?? 'openai-compatible', model: opts.model, price: opts.price,
    async chat(req) {
      const res = await fetch(`${opts.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${opts.apiKey}` },
        body: JSON.stringify({
          model: opts.model, max_tokens: req.maxTokens ?? 1500, temperature: req.temperature ?? 0.7,
          messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }],
        }),
      });
      if (!res.ok) throw new Error(`${opts.name ?? 'openai-compatible'} ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const j: any = await res.json();
      const text = j.choices?.[0]?.message?.content ?? '';
      const ti = j.usage?.prompt_tokens ?? est(req.system + req.user), to = j.usage?.completion_tokens ?? est(text);
      return { text, tokensIn: ti, tokensOut: to, usd: cost(opts.price, ti, to), provider: opts.name ?? 'openai-compatible', model: opts.model };
    },
  };
}

/** Anthropic Messages API. */
export function anthropic(opts: { apiKey: string; model: string; price: [number, number] }): ModelProvider {
  return {
    name: 'anthropic', model: opts.model, price: opts.price,
    async chat(req) {
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': opts.apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: opts.model, max_tokens: req.maxTokens ?? 1500, temperature: req.temperature ?? 0.7,
          system: req.system, messages: [{ role: 'user', content: req.user }],
        }),
      });
      if (!res.ok) throw new Error(`anthropic ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const j: any = await res.json();
      const text = (j.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
      const ti = j.usage?.input_tokens ?? 0, to = j.usage?.output_tokens ?? 0;
      return { text, tokensIn: ti, tokensOut: to, usd: cost(opts.price, ti, to), provider: 'anthropic', model: opts.model };
    },
  };
}

/** Deterministic scripted provider for tests and dry runs. `script(role, user)` returns the raw text. */
export function scripted(script: (system: string, user: string) => string): ModelProvider {
  return {
    name: 'scripted', model: 'scripted', price: [0, 0],
    async chat(req) {
      const text = script(req.system, req.user);
      return { text, tokensIn: est(req.system + req.user), tokensOut: est(text), usd: 0, provider: 'scripted', model: 'scripted' };
    },
  };
}

/** Workers AI models answer in different shapes (legacy `response`, chat-completions `choices`, responses `output`). */
export function replyText(r: any): string {
  if (typeof r?.response === 'string') return r.response;
  const c = r?.choices?.[0]?.message?.content; if (typeof c === 'string') return c;
  if (typeof r?.output_text === 'string') return r.output_text;
  const o = Array.isArray(r?.output) ? r.output.flatMap((x: any) => x?.content ?? []).map((x: any) => x?.text).filter((t: any) => typeof t === 'string').join('') : '';
  if (o) return o;
  return JSON.stringify(r?.response ?? r);
}
