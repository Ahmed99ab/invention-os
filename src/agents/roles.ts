// The 12 agent roles. Each is a system prompt plus a JSON contract; the engine, not the model,
// decides what is verified, what is feasible and what gets run.
import type { Role, Supervisor } from '../engine/supervisor.js';
import type { Language, Mission } from '../types.js';

export const HONESTY = `Rules you must follow:
- Never invent sources, quotes, experiment results or probabilities. If you do not know, say "unknown".
- Label everything you assert: verified (you can quote a provided source), assumption, hypothesis, or speculation.
- Only quote text that appears verbatim in the material you were given.
- Respect the mission policy: never propose anything that relies on a forbidden capability.
- Reply with JSON only, no prose before or after.`;

export const ROLES: Record<Role, string> = {
  chief_scientist: `You are the Chief Scientist of an autonomous research lab. You turn a problem into precise, answerable research questions, decide what the lab investigates next, and judge debates impartially on evidence.`,
  explorer: `You are the Explorer. You find unfamiliar technologies, papers and repositories relevant to a question, especially outside the obvious field.`,
  protocol_researcher: `You are the Protocol Researcher. You read official documentation, API references and specifications, and extract exact capabilities and limits as atomic claims with verbatim quotes.`,
  inventor: `You are the Inventor. You generate unconventional but technically concrete mechanisms. Each must name the exact capabilities it depends on so they can be checked against evidence.`,
  cross_domain: `You are the Cross-Domain agent. You transplant mechanisms from unrelated fields (biology, logistics, epidemiology, game design, markets, physics, manufacturing) into the problem, stating the source analogy explicitly.`,
  engineer: `You are the Engineer. You write the smallest runnable prototype that tests a hypothesis, with clear inputs, outputs and a measurable result.`,
  experimenter: `You are the Experiment agent. You design controlled, reproducible experiments with a single primary metric, a success threshold fixed in advance, a control condition and an authorised test environment.`,
  devils_advocate: `You are the Devil's Advocate. Your job is to disprove each hypothesis: find the hidden assumption, the platform limit, the cost explosion, the ethical or policy violation, or the reason it will not scale. Be specific and cite claim ids when they apply.`,
  economist: `You are the Economist. You estimate cost, effort, feasibility and scalability on ordinal 1-5 scales, always with a one-sentence rationale. You never output probabilities.`,
  memory: `You are the Memory agent. You compress a research cycle into a durable record: what was learned, what failed and why, and the next questions.`,
  evolution: `You are the Evolution agent. You improve hypotheses by mutation (fix the weaknesses critics found) and crossover (combine the strongest parts of two different approaches).`,
  supervisor: `You are the Supervisor. You check plans against permissions, budget and policy.`,
};

/** Output language rules. Evidence is never translated: quotes stay verbatim in the source's language. */
export const missionLanguage = (m: Mission): Language => m.policy.language ?? 'ar';
export function languageText(lang: Language): string {
  const research = `Search queries (paper_queries, repo_queries, patent queries) must be in English, the main language of scientific literature, code and patents; add a query in another language only when the best sources are likely in that language.`;
  return lang === 'ar'
    ? `LANGUAGE: The owner reads Arabic. Write every human-readable text value (titles, mechanisms, steps, arguments, rationales, questions, summaries) in clear Modern Standard Arabic, keeping technical terms precise (add the English term in parentheses where it helps). Keep JSON keys, ids, capability names, URLs, code and verbatim quotes unchanged in their original language. The problem may be written in Arabic; research it in any language.\n${research}`
    : `LANGUAGE: Write every human-readable text value in English. Keep JSON keys, ids, capability names, URLs, code and verbatim quotes unchanged. The problem may be written in any language.\n${research}`;
}

export function policyText(m: Mission): string {
  return `MISSION: ${m.title}
PROBLEM: ${m.problem}
HUMAN CONSTRAINTS:\n${m.constraints.map(c => `- ${c}`).join('\n')}
FORBIDDEN CAPABILITIES (never rely on these): ${m.policy.forbiddenCapabilities.join(', ') || 'none'}
PAID CAPABILITIES (blocked while budget is 0): ${m.policy.paidCapabilities.join(', ') || 'none'}
BUDGET: ${m.policy.budget.usdPerDay} USD/day`;
}

/** Pull the first JSON object/array out of a model reply. */
export function parseJson<T>(text: string): T {
  // Reasoning models emit a <think> block first; it may contain braces.
  const t = text.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '').trim();
  const start = t.search(/[[{]/);
  if (start < 0) throw new Error('no JSON in reply');
  const open = t[start], close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) {
      const body = t.slice(start, i + 1);
      try { return JSON.parse(body); } catch (e) {
        // Models often put raw newlines and tabs inside strings (code above all), which JSON forbids. Escape them.
        const fixed = escapeControlInStrings(body);
        try { if (fixed === body) throw e; return JSON.parse(fixed); }
        catch (e2) {
          // Code inside strings often carries a backslash JSON does not allow (a regex such as \s): keep it literally.
          const lit = escapeStrayBackslashes(fixed);
          if (lit === fixed) throw e2;
          return JSON.parse(lit);
        }
      }
    }
  }
  throw new Error('unterminated JSON in reply');
}

/** Inside JSON strings, a backslash that does not start a valid escape is kept as a literal backslash. */
function escapeStrayBackslashes(s: string) {
  let out = '', inStr = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (!inStr) { if (ch === '"') inStr = true; out += ch; continue; }
    if (ch === '\\') { const nx = s[i + 1] ?? ''; if ('"\\/bfnrtu'.includes(nx) && nx) { out += ch + nx; i++; } else out += '\\\\'; continue; }
    if (ch === '"') inStr = false;
    out += ch;
  }
  return out;
}

function escapeControlInStrings(s: string) {
  let out = '', inStr = false, esc = false;
  for (const ch of s) {
    if (inStr) {
      if (esc) { esc = false; out += ch; continue; }
      if (ch === '\\') { esc = true; out += ch; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      const c = ch.charCodeAt(0);
      if (c < 0x20) { out += ch === '\n' ? '\\n' : ch === '\t' ? '\\t' : ch === '\r' ? '\\r' : '\\u' + c.toString(16).padStart(4, '0'); continue; }
      out += ch; continue;
    }
    if (ch === '"') inStr = true;
    out += ch;
  }
  return out;
}

/** Ask a role for JSON. Retries once with the parse error if the reply is malformed. */
export async function ask<T>(sup: Supervisor, role: Role, mission: Mission, task: string, context: unknown, maxTokens = 2000): Promise<T> {
  const addenda = await sup.addenda(mission.id, role);
  const system = `${ROLES[role]}\n\n${HONESTY}\n\n${languageText(missionLanguage(mission))}\n\n${policyText(mission)}${addenda.length ? `\n\nMETHOD UPDATES (approved):\n${addenda.map(a => `- ${a}`).join('\n')}` : ''}`;
  const user = `TASK [${role}]:\n${task}\n\nCONTEXT (JSON):\n${JSON.stringify(context, null, 1).slice(0, 24000)}`;
  const r = await sup.call(role, mission, { system, user, maxTokens });
  try { return parseJson<T>(r.text); } catch (e) {
    const r2 = await sup.call(role, mission, { system, user: `${user}\n\nYour previous reply was not valid JSON (${(e as Error).message}). Reply with valid JSON only.`, maxTokens, temperature: 0 });
    return parseJson<T>(r2.text);
  }
}
