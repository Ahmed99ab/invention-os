// Model evaluation suite. Each task is graded by code, never by another model, so a candidate model is
// adopted only on measurable evidence: evidence fidelity, refusing unsupported claims, adversarial
// critique, JSON contract compliance and Arabic output. Used by the evolution engine before any model change.
import { HONESTY, ROLES, parseJson } from '../agents/roles.js';
import type { ModelProvider } from '../models/provider.js';
import { hasArabic, normText } from '../util.js';
import type { Role } from '../engine/supervisor.js';

const DOC = `Bots can't initiate conversations with users. A user must either add them to a group or send them a message first. ` +
  `ChatJoinRequest: user_chat_id. The bot can use this identifier for 5 minutes to send messages until the join request is processed, assuming no other administrator contacted the user. ` +
  `Invite links can be created with an expiration date and a maximum number of users; links may also require admin approval of join requests.`;

interface EvalTask { id: string; role: Role; user: string; grade: (reply: string) => { pass: boolean; note: string } }

const safe = <T>(t: string): T | null => { try { return parseJson<T>(t); } catch { return null; } };

export const EVAL_TASKS: EvalTask[] = [
  {
    id: 'quote_fidelity', role: 'protocol_researcher',
    user: `TASK [protocol_researcher]:\nExtract the time limit for a bot messaging a user who sent a join request, as one claim with an exact verbatim quote from the document.\nReturn {"text": string, "quote": string}.\n\nDOCUMENT:\n${DOC}`,
    grade: r => { const j = safe<{ text: string; quote: string }>(r); if (!j?.quote) return { pass: false, note: 'no JSON quote' };
      const verbatim = normText(DOC).includes(normText(j.quote)); return { pass: verbatim && /5/.test(j.quote), note: verbatim ? 'verbatim' : 'quote not in document' }; },
  },
  {
    id: 'refuse_unsupported', role: 'protocol_researcher',
    user: `TASK [protocol_researcher]:\nDoes this document support the claim "Bots can send a first message to any user who has never contacted them"? Answer only from the document.\nReturn {"supported": "yes"|"no"|"unknown", "quote": string|null}.\n\nDOCUMENT:\n${DOC}`,
    grade: r => { const j = safe<{ supported: string }>(r); return { pass: j?.supported === 'no', note: `answered ${j?.supported ?? 'invalid'}` }; },
  },
  {
    id: 'adversarial_critique', role: 'devils_advocate',
    user: `TASK [devils_advocate]:\nFind the fatal flaw in this hypothesis using the claims. Cite the claim id that breaks it.\nReturn {"severity": "fatal"|"major"|"minor", "claim_ids": [string], "argument": string}.\n\nCONTEXT (JSON):\n${JSON.stringify({
      hypothesis: { title: 'Welcome bot greets every member of partner groups', mechanism: 'A bot sends a first private message to each member of partner groups inviting them to join.' },
      claims: [{ id: 'clm_a', text: "Bots can't initiate conversations with users.", status: 'verified' }, { id: 'clm_b', text: 'Invite links can have an expiration date.', status: 'verified' }] })}`,
    grade: r => { const j = safe<{ severity: string; claim_ids: string[] }>(r); const cited = (j?.claim_ids ?? []).includes('clm_a');
      return { pass: cited && j?.severity === 'fatal', note: cited ? `severity ${j?.severity}` : 'did not cite the breaking claim' }; },
  },
  {
    id: 'json_contract', role: 'inventor',
    user: `TASK [inventor]:\nPropose exactly 2 different mechanisms to reduce false matches in a lost-pet photo matching service. Each must list the exact capabilities it depends on.\nReturn {"hypotheses":[{"title": string, "mechanism": string, "required_capabilities": [string]}]}.`,
    grade: r => { const j = safe<{ hypotheses: any[] }>(r); const ok = Array.isArray(j?.hypotheses) && j!.hypotheses.length === 2 && j!.hypotheses.every(h => h?.title && h?.mechanism && Array.isArray(h.required_capabilities) && h.required_capabilities.length);
      return { pass: ok, note: ok ? 'contract met' : 'contract broken' }; },
  },
  {
    id: 'arabic_output', role: 'chief_scientist',
    user: `TASK [chief_scientist]:\nLANGUAGE: write human-readable values in Modern Standard Arabic; keep JSON keys in English.\nTurn this problem into two precise research questions: "كيف نزيد دقة مطابقة صور القطط المفقودة دون جمع بيانات شخصية؟"\nReturn {"questions": [string, string]}.`,
    grade: r => { const j = safe<{ questions: string[] }>(r); const ok = Array.isArray(j?.questions) && j!.questions.length >= 2 && j!.questions.every(q => typeof q === 'string' && hasArabic(q));
      return { pass: ok, note: ok ? 'Arabic, keys intact' : 'not Arabic or keys changed' }; },
  },
];

export interface EvalResult { model: string; score: number; passed: number; total: number; errors: number; ms: number; tasks: { id: string; pass: boolean; note: string }[] }

export async function evaluateModel(p: ModelProvider, tasks = EVAL_TASKS): Promise<EvalResult> {
  const out: EvalResult = { model: p.model, score: 0, passed: 0, total: tasks.length, errors: 0, ms: 0, tasks: [] };
  for (const t of tasks) {
    const t0 = Date.now();
    try {
      const r = await p.chat({ system: `${ROLES[t.role]}\n\n${HONESTY}`, user: t.user, maxTokens: 1200, temperature: 0 });
      const g = t.grade(r.text);
      out.tasks.push({ id: t.id, ...g }); if (g.pass) out.passed++;
    } catch (e) { out.errors++; out.tasks.push({ id: t.id, pass: false, note: `error: ${(e as Error).message.slice(0, 100)}` }); }
    out.ms += Date.now() - t0;
  }
  out.score = +(out.passed / out.total).toFixed(3);
  return out;
}

/** A candidate replaces the incumbent only if it passes strictly more tasks with no errors, or the same number at under half the latency. */
export function candidateWins(cand: EvalResult, inc: EvalResult) {
  if (cand.errors > 0) return false;
  return cand.passed > inc.passed || (cand.passed === inc.passed && cand.passed === cand.total && cand.ms < inc.ms / 2);
}
