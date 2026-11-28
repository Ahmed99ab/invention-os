// Offline fixtures: a scripted "lab" of agents and fake documentation, so the whole loop
// can be exercised deterministically without network or model costs.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { scripted } from '../src/models/provider.js';
import type { ResearchTools } from '../src/tools/research.js';

export const DOCS: Record<string, string> = {
  'https://core.telegram.org/bots': `<html><title>Bots</title><body><h3>How are bots different from users?</h3><p>Bots can't initiate conversations with users. A user must either add them to a group or send them a message first.</p></body></html>`,
  'https://core.telegram.org/api/invites': `<title>Invites</title><p>Invite links can be created with an expiration date and a maximum number of users; links may also require admin approval of join requests.</p>`,
  'https://core.telegram.org/bots/api': `<title>Bot API</title><p>ChatJoinRequest: user_chat_id. The bot can use this identifier for 5 minutes to send messages until the join request is processed, assuming no other administrator contacted the user.</p><p>Bots can send at most 20 messages per minute to the same group.</p>`,
  'https://core.telegram.org/api/folders': `<title>Folders</title><p>Shared folders: users can share chat folders with a link, letting others join all chats in the folder at once.</p>`,
  'https://core.telegram.org/bots/features': `<title>Features</title><p>Deep linking: a start parameter of up to 64 characters is passed to the bot when the user presses Start.</p>`,
};

export const fakeTools = (): ResearchTools => ({
  async fetchDoc(url) {
    const html = DOCS[url];
    if (!html) throw new Error(`fixture missing for ${url}`);
    const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return { url, title: url, text };
  },
  async searchPapers() { return [{ title: 'Viral marketing on social networks', url: 'http://arxiv.org/abs/0000.00000', summary: 'Referral cascades in opt-in networks.' }]; },
  async searchRepos() { return []; },
  async inspectRepo(name) {
    return { url: `https://github.com/${name}`, title: name, text: `REPO ${name}\nFILES:\nbot/collector.py\nbot/monitor.py\ndb/schema.sql\n--- README.md\nCollects messages from public groups with Telethon. Stores user ids and usernames in PostgreSQL.` };
  },
});

const ctx = (user: string) => JSON.parse(user.slice(user.indexOf('CONTEXT (JSON):\n') + 16).split('\n\nYour previous reply')[0]);

/** Quotes the scripted researcher "finds". The /api/recommend one is fabricated on purpose. */
const QUOTES: Record<string, string> = {
  'https://core.telegram.org/bots': "Bots can't initiate conversations with users. A user must either add them to a group or send them a message first.",
  'https://core.telegram.org/api/invites': 'Invite links can be created with an expiration date and a maximum number of users',
  'https://core.telegram.org/bots/api': 'The bot can use this identifier for 5 minutes to send messages until the join request is processed',
  'https://core.telegram.org/api/folders': 'users can share chat folders with a link, letting others join all chats in the folder at once',
  'https://core.telegram.org/bots/features': 'a start parameter of up to 64 characters is passed to the bot',
};

const H = (title: string, mechanism: string, caps: string[], niche: string, extra: Record<string, unknown> = {}) => ({
  title, mechanism, required_capabilities: caps, implementation: ['build bot', 'measure'], niche,
  validation: { metric: 'opt-in joins per 100 link views', method: 'A/B against plain link', successThreshold: '>= 2x control', environment: 'own community + consenting test accounts' },
  ...extra,
});

export function lab(opts: { fabricate?: boolean; cycle2?: boolean; labSpec?: boolean } = {}) {
  let ideationRound = 0;
  return scripted((system, user) => {
    const role = /TASK \[(\w+)\]/.exec(user)?.[1];
    if (!role && user.includes('List up to 12 distinct')) {
      return JSON.stringify({ solutions: [
        { title: 'Post invite link in partner groups', mechanism: 'Ask other admins to share the invite link.', required_capabilities: ['tg.invite_link.create'] },
        { title: 'Mass DM the collected user list', mechanism: 'Send direct messages to every collected user id.', required_capabilities: ['tg.account.bulk_unsolicited_messaging'] },
        { title: 'Run Telegram Ads', mechanism: 'Buy sponsored messages in cat channels.', required_capabilities: ['tg.ads.sponsored_messages'] },
      ] });
    }
    const c = ctx(user);
    if (role === 'chief_scientist' && user.includes('knowledge gaps')) {
      return JSON.stringify({ focus: 'verify join-request and folder mechanics', gaps: [{ question: 'What are the bot rate limits in groups?', capability: 'tg.bot.rate_limits' }] });
    }
    if (role === 'protocol_researcher' && user.includes('Does this document support')) {
      const url = c.document.url as string;
      const quote = QUOTES[url] ?? 'This sentence is not in the document.';
      return JSON.stringify({ supported: 'yes', quote });
    }
    if (role === 'protocol_researcher' && user.includes('Plan research')) {
      return JSON.stringify({ urls: ['https://core.telegram.org/bots/api'], paper_queries: ['opt-in referral cascades'], repo_queries: [] });
    }
    if (role === 'protocol_researcher' && user.includes('Extract atomic claims')) {
      const claims = [{ text: 'Bots may send at most 20 messages per minute to one group.', capability: 'tg.bot.rate_limits', effect: 'limits', quote: 'Bots can send at most 20 messages per minute to the same group.', url: 'https://core.telegram.org/bots/api' }];
      if (opts.fabricate) claims.push({ text: 'Bots can DM any public group member.', capability: 'tg.bot.dm_group_members', effect: 'enables', quote: 'Bots may message every member of any public group.', url: 'https://core.telegram.org/bots/api' } as any);
      return JSON.stringify({ claims });
    }
    if (role === 'inventor' && user.includes('Propose')) {
      ideationRound++;
      if (ideationRound > 1 || opts.cycle2) {
        return JSON.stringify({ hypotheses: [H('Mass DM the collected user list', 'Send direct messages to every collected user id inviting them to the community.', ['tg.account.bulk_unsolicited_messaging', 'data.collected_ids_outreach'], 'bot-funnel')] });
      }
      return JSON.stringify({ hypotheses: [
        H('Join-request welcome funnel', 'Publish invite links that require a join request; a bot greets each requester within the allowed window and approves them after a short opt-in question.', ['tg.invite_link.create', 'tg.join_request.bot_dm'], 'invite-surface'),
        H('Mass DM the collected user list', 'Send direct messages to every collected user id inviting them to the community.', ['tg.account.bulk_unsolicited_messaging', 'data.collected_ids_outreach'], 'bot-funnel'),
        H('Shared cat-rescue folder with partner admins', 'Partner admins of other cat groups add a shared folder link containing all participating groups.', ['tg.chatlist.share', 'tg.partner.admin_consent'], 'partnership', { new_capabilities: [{ capability: 'tg.partner.admin_consent', question: 'Will partner admins agree to post a shared folder?' }] }),
      ] });
    }
    if (role === 'cross_domain') {
      return JSON.stringify({ hypotheses: [
        H('Epidemic-style referral chains', 'Like contact tracing in reverse: each member gets a personal deep link; a Mini App lets them share an adoption card to chats they choose; attribution via start parameter.', ['tg.deep_link.start_param', 'tg.mini_app.user_share'], 'network-effect', { cross_domain: 'epidemiology' }),
        H('Affiliate commissions for referrers', 'Pay members Stars for each referral through a bot affiliate program.', ['tg.bot.affiliate_program'], 'network-effect', { cross_domain: 'retail affiliate marketing' }),
      ] });
    }
    if (role === 'devils_advocate' && user.includes("Find the lab's blind spots")) {
      return JSON.stringify({ blind_spots: [{ kind: 'opportunity', text: 'Do cat owners search for adoption help outside Telegram first (e.g. web search) and could a public landing page convert them?', why: 'every idea assumes the audience is already on Telegram', capability: 'web.landing_page.deep_link' }] });
    }
    if (role === 'devils_advocate') {
      return JSON.stringify({ critiques: c.hypotheses.map((h: any) => ({ id: h.id, argument: `Strongest objection to ${h.title}`, severity: /folder/i.test(h.title) ? 'fatal' : 'major' })) });
    }
    if (role === 'inventor' && user.includes('Rebut')) {
      return JSON.stringify({ rebuttals: Object.keys(c.transcript).map(id => ({ id, argument: 'Addressed by measuring opt-in only.' })) });
    }
    if (role === 'chief_scientist' && user.includes('Judge the debate')) {
      return JSON.stringify({ verdicts: c.hypotheses.map((h: any) => ({ id: h.id, survives: !/folder/i.test(h.title), score: /Join-request/.test(h.title) ? 0.8 : 0.6, reason: /folder/i.test(h.title) ? 'depends on unconfirmed partner consent and no fallback' : 'objection answered' })) });
    }
    if (role === 'economist') {
      return JSON.stringify({ ratings: c.hypotheses.map((h: any) => ({ id: h.id, feasibility: /Join-request/.test(h.title) ? 5 : 3, impact: 4, cost: 1, rationale: 'free platform features' })) });
    }
    if (role === 'evolution') {
      return JSON.stringify({ children: [H(`${c.A.title} v2`, `${c.A.mechanism} Adds a one-question consent step before approval.`, c.A.required_capabilities, c.A.niche)] });
    }
    if (role === 'experimenter' && opts.labSpec && /Epidemic/.test(c.hypothesis.title)) {
      return JSON.stringify({ kind: 'simulation', plan: 'Virtual lab: seed the referral card through well-connected members versus random members.', metric: 'reach_rate', success_threshold: 'hubs higher by 20%', environment: 'virtual lab', control: 'random seeds',
        lab_spec: { title: 'Referral seeding: hubs versus random', hypothesis: { text: 'Seeding a share card through well-connected members reaches more people than random members.', metric: 'reach_rate', treatment: 'hubs', control: 'random', direction: 'higher', minEffect: 0.2, relative: true },
          model: 'propagation', base: { population: 800, seeds: 10, topic: 'pets', lang: 'ar', quality: 0.8 }, arms: [{ name: 'random', inputs: { seedStrategy: 'random' } }, { name: 'hubs', inputs: { seedStrategy: 'hubs' } }], replications: { min: 5, max: 10 }, sensitivity: { skip: true } } });
    }
    if (role === 'experimenter' && /Epidemic/.test(c.hypothesis.title)) {
      // A real, runnable simulation: branching-process model of opt-in referral sharing.
      const code = `let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const runs = 200, members = 50, shareP = 0.3, joinP = 0.08, reach = 12; let joins = 0;
for (let r = 0; r < runs; r++) { let gen = members, total = 0;
  for (let g = 0; g < 4 && gen > 0; g++) { let next = 0; for (let i = 0; i < gen; i++) if (rnd() < shareP) for (let k = 0; k < reach; k++) if (rnd() < joinP) next++; total += next; gen = next; }
  joins += total; }
const perMember = joins / runs / members;
console.log(JSON.stringify({ passed: perMember >= 0.2, metric_value: +perMember.toFixed(3), result: 'simulated opt-in joins per existing member over 4 generations' }));`;
      return JSON.stringify({ kind: 'simulation', plan: 'Branching-process simulation of opt-in sharing.', metric: 'joins per member', success_threshold: '>= 0.2', environment: 'sandbox', control: 'shareP = 0', prototype_code: code });
    }
    if (role === 'explorer' && user.includes('most conventional')) {
      return JSON.stringify({ solutions: [
        { title: 'Post the invite link in other cat groups', mechanism: 'Share the invite link in other groups.', required_capabilities: ['tg.invite_link.create'] },
        { title: 'Run paid Telegram ads', mechanism: 'Buy sponsored messages.', required_capabilities: ['tg.ads.sponsored_messages'] },
      ] });
    }
    if (role === 'engineer') {
      return JSON.stringify({ prototype_code: 'console.log(JSON.stringify({passed:true,metric_value:1,result:"engineer stub"}))' });
    }
    if (role === 'supervisor') {
      return JSON.stringify({ role: 'protocol_researcher', content: 'Prefer method reference pages over overview pages when planning URLs.', rationale: 'overview pages produced fewer verifiable quotes' });
    }
    if (role === 'protocol_researcher' && user.includes("owner's existing project")) {
      return JSON.stringify({ claims: [
        { text: 'The CRM collects public group messages with Telethon.', capability: 'project.telegram_crm.collect_public_messages', effect: 'enables', quote: 'Collects messages from public groups with Telethon.' },
        { text: 'The CRM can send messages to users.', capability: 'project.telegram_crm.send_messages', effect: 'enables', quote: 'Sends invitations to every stored user.' },
      ] });
    }
    if (role === 'experimenter') {
      return JSON.stringify({ kind: 'live', plan: 'Two invite links in the owner\'s own channel for 14 days.', metric: 'join rate', success_threshold: '>= 2x control', environment: 'own channel', control: 'plain invite link' });
    }
    if (role === 'memory') {
      return JSON.stringify({ summary: 'Cycle recorded.', next_questions: [] });
    }
    throw new Error(`unscripted call for role ${role}: ${user.slice(0, 120)}`);
  });
}

/** An in-memory stand-in for Cloudflare D1 that is as strict as the real one: binding undefined, an object or an
 *  array throws D1_TYPE_ERROR, so type errors are caught by tests instead of in production. */
export function strictD1(raw: { prepare(sql: string): { all(...p: any[]): unknown[]; run(...p: any[]): unknown } }) {
  const check = (p: unknown[]) => p.map((v, i) => {
    if (v === undefined || (typeof v === 'object' && v !== null && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v)))
      throw new Error(`D1_TYPE_ERROR: Type '${v === undefined ? 'undefined' : typeof v}' not supported for value '${String(v)}' (parameter ${i + 1})`);
    return typeof v === 'boolean' ? Number(v) : v;
  }) as any[];
  return { prepare: (sql: string) => { let params: unknown[] = []; const st = { bind: (...p: unknown[]) => { params = check(p); return st; }, all: async () => ({ results: raw.prepare(sql).all(...params) }), run: async () => { raw.prepare(sql).run(...params); return {}; } }; return st; } };
}

/** Every benchmark plug-in manifest in lab/benchmarks/, as the compute runner registers them. */
export function plugins(): any[] {
  const root = new URL('../../', import.meta.url);
  return readdirSync(new URL('lab/benchmarks/', root)).map(d => new URL(`lab/benchmarks/${d}/benchmark.json`, root)).filter(u => existsSync(u)).map(u => JSON.parse(readFileSync(u, 'utf8')));
}
