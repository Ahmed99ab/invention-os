// Record / replay for reproducible runs. Every model exchange and every fetched document is saved;
// a replay run feeds the same bytes back, so a result can be re-derived without a model or network.
import type { ChatRequest, ModelProvider } from '../models/provider.js';
import type { ResearchTools } from '../tools/research.js';
import { sha256 } from '../util.js';

export interface Tape {
  model: { key: string; role: string; request: ChatRequest; text: string; tokensIn: number; tokensOut: number; usd: number; provider: string; model: string }[];
  tools: { key: string; op: string; arg: string; ok: boolean; value: unknown }[];
}
export const emptyTape = (): Tape => ({ model: [], tools: [] });
const role = (user: string) => /TASK \[(\w+)\]/.exec(user)?.[1] ?? 'baseline';

export function recordingProvider(inner: ModelProvider, tape: Tape): ModelProvider {
  return {
    ...inner,
    async chat(req) {
      const r = await inner.chat(req);
      tape.model.push({ key: await sha256(req.system + '\u0000' + req.user), role: role(req.user), request: req, text: r.text, tokensIn: r.tokensIn, tokensOut: r.tokensOut, usd: r.usd, provider: r.provider, model: r.model });
      return r;
    },
  };
}

/** Replays by exact request hash first, then by order within the same role (prompts embed ids that differ between runs). */
export function replayProvider(tape: Tape): ModelProvider {
  const used = new Set<number>();
  return {
    name: 'replay', model: tape.model[0]?.model ?? 'replay', price: [0, 0],
    async chat(req) {
      const key = await sha256(req.system + '\u0000' + req.user);
      let i = tape.model.findIndex((e, j) => !used.has(j) && e.key === key);
      if (i < 0) i = tape.model.findIndex((e, j) => !used.has(j) && e.role === role(req.user));
      if (i < 0) throw new Error(`replay tape exhausted for role ${role(req.user)}`);
      used.add(i);
      const e = tape.model[i];
      return { text: e.text, tokensIn: e.tokensIn, tokensOut: e.tokensOut, usd: 0, provider: 'replay', model: e.model };
    },
  };
}

export function recordingTools(inner: ResearchTools, tape: Tape): ResearchTools {
  const wrap = <A extends unknown[], R>(op: string, f: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
    const arg = JSON.stringify(a);
    try { const v = await f(...a); tape.tools.push({ key: `${op}:${arg}`, op, arg, ok: true, value: v }); return v; }
    catch (e) { tape.tools.push({ key: `${op}:${arg}`, op, arg, ok: false, value: (e as Error).message }); throw e; }
  };
  return {
    fetchDoc: wrap('fetchDoc', inner.fetchDoc.bind(inner)),
    searchPapers: wrap('searchPapers', inner.searchPapers.bind(inner)),
    searchRepos: wrap('searchRepos', inner.searchRepos.bind(inner)),
    inspectRepo: wrap('inspectRepo', inner.inspectRepo.bind(inner)),
    ...(inner.searchPatents ? { searchPatents: wrap('searchPatents', inner.searchPatents.bind(inner)) } : {}),
  };
}

export function replayTools(tape: Tape): ResearchTools {
  const get = (op: string) => async (...a: unknown[]): Promise<any> => {
    const hit = tape.tools.find(t => t.key === `${op}:${JSON.stringify(a)}`);
    if (!hit) throw new Error(`not on tape: ${op} ${JSON.stringify(a)}`);
    if (!hit.ok) throw new Error(String(hit.value));
    return hit.value;
  };
  return { fetchDoc: get('fetchDoc'), searchPapers: get('searchPapers'), searchRepos: get('searchRepos'), inspectRepo: get('inspectRepo'),
    ...(tape.tools.some(t => t.op === 'searchPatents') ? { searchPatents: get('searchPatents') } : {}) };
}
