// Executable experiment models. Each model is a mechanism (discrete-event queue, choice model, network cascade),
// not a language model's guess. Every number it uses is a labelled parameter (params.ts) and every result is
// computed from a seeded random stream, so the same spec and seed give the same result.
import { P, type ParamSet } from './params.js';
import { Rng } from './rng.js';
import { EventQueue } from './des.js';
import { preferentialAttachment } from './network.js';
import { PLATFORMS, type PlatformModel, type RateLimit } from './platforms.js';
import { POPULATION_PARAMS, RESPONSE_PARAMS, TOPICS, makePopulation, respond, type Person, type Stimulus, type Topic } from './population.js';
import { quantile } from './stats.js';

export interface ModelCtx { inputs: Record<string, any>; v: Record<string, number>; rng: Rng; platform?: PlatformModel }
export interface ModelRun { metrics: Record<string, number>; events: number }
export interface MetricInfo { ar: string; en: string; better: 'higher' | 'lower' }
export interface LabModel {
  id: string; title: { ar: string; en: string };
  method: string;                                   // methodology, for the report
  needsPlatform: boolean;
  params(platform?: PlatformModel): ParamSet;
  metrics: Record<string, MetricInfo>;
  run(ctx: ModelCtx): ModelRun;
  validation: string[];                             // real-world evidence that would confirm or refute the result
  limitations: string[];
}

// ---------- API workload: DES of a client sending through a platform's documented rate limits ----------

const API_PARAMS: ParamSet = {
  retryAfterMultiplier: P(1, 'estimated', { range: [1, 4], note: 'how much longer than the window the platform asks clients to wait after a 429' }),
  safety: P(0.9, 'estimated', { range: [0.7, 1], note: 'fraction of a documented limit a careful client uses' }),
  maxRetries: P(6, 'estimated'),
};

type Msg = { id: number; chat: number; group: boolean; attempts: number; firstSend: number };
type Ev = { k: 'arrive' | 'resp' | 'send'; m: Msg; code?: number; retry?: number };

/** Sliding-window limiter, used both as the platform's enforcement and as a careful client's local mirror. */
class Windows {
  private q = new Map<string, number[]>();
  constructor(private limits: RateLimit[]) {}
  private keys(m: Msg) {
    return this.limits.map((l, i) => {
      if (l.scope === 'per_chat') return `${i}:c${m.chat}`;
      if (l.scope === 'per_group') return m.group ? `${i}:g${m.chat}` : null;
      return `${i}`;                                // global, per_user (one sending account), per_app_day
    });
  }
  /** Earliest time >= t at which every window has room. */
  nextFree(m: Msg, t: number) {
    let at = t;
    this.keys(m).forEach((k, i) => {
      if (!k) return; const l = this.limits[i], w = l.windowSec * 1000, arr = this.q.get(k);
      if (!arr) return;
      while (arr.length && arr[0] <= at - w) arr.shift();
      if (arr.length >= l.limit) at = Math.max(at, arr[arr.length - l.limit] + w);
    });
    return at;
  }
  take(m: Msg, t: number) { this.keys(m).forEach(k => { if (!k) return; let a = this.q.get(k); if (!a) this.q.set(k, a = []); a.push(t); }); }
}

export const apiWorkload: LabModel = {
  id: 'api_workload', title: { ar: 'حمل واجهة برمجية افتراضي', en: 'Virtual API workload' }, needsPlatform: true,
  method: 'Discrete-event simulation. A virtual platform enforces the documented rate limits as sliding windows and answers 429 with retry_after when a window is full; requests have log-normal latency and a transient error rate. The client strategy is the treatment: naive (concurrent workers, retry on 429), paced (one global token rate), or per_chat_queue (a local mirror of every documented window).',
  params: pl => ({ ...API_PARAMS, ...(pl?.params ?? {}) }),
  metrics: {
    makespan_s: { ar: 'زمن إيصال الكل (ث)', en: 'Time to deliver all (s)', better: 'lower' },
    throughput_per_s: { ar: 'الإنتاجية (رسالة/ث)', en: 'Throughput (msg/s)', better: 'higher' },
    http_429: { ar: 'رفض بسبب الحد (429)', en: 'Rate-limit refusals (429)', better: 'lower' },
    rate_limit_ratio: { ar: 'نسبة الرفض للطلبات', en: '429s per request', better: 'lower' },
    failed: { ar: 'رسائل فشلت', en: 'Messages failed', better: 'lower' },
    p95_delay_s: { ar: 'تأخير الإيصال p95 (ث)', en: 'Delivery delay p95 (s)', better: 'lower' },
    requests: { ar: 'إجمالي الطلبات', en: 'Requests sent', better: 'lower' },
    cost_usd: { ar: 'التكلفة ($)', en: 'Cost ($)', better: 'lower' },
  },
  run: ctx => { const r = simulateDelivery(ctx); return { metrics: r.metrics, events: r.events }; },
  validation: ['Send a small consented batch (for example 200 messages to opted-in test accounts) with each strategy and record 429 counts and retry_after values; compare with the predicted ratio.', 'Record real latency percentiles from the bot\'s own logs and calibrate latencyMedianMs and latencySigma.'],
  limitations: ['Platform limits beyond the documented ones (hidden flood controls, per-IP limits) are not modelled.', 'retry_after lengths after repeated violations are estimated, not documented.'],
};

/** Shared by api_workload and combined: returns per-message delivery delays too. */
export function simulateDelivery(ctx: ModelCtx) {
  const { inputs: I, v, rng } = ctx; const pl = ctx.platform!;
  const n: number = I.events ?? 1000, groups: number = I.groups ?? 0, groupShare: number = groups ? (I.groupShare ?? 0.2) : 0;
  const chats: number = I.chats ?? n, strategy: string = I.strategy ?? 'naive', C: number = I.concurrency ?? 30;
  const server = new Windows(pl.rateLimits);
  const msgs: Msg[] = Array.from({ length: n }, (_, i) => {
    const group = groupShare > 0 && rng.bernoulli(groupShare);
    return { id: i, chat: group ? chats + rng.int(groups) : (I.chats ? rng.int(chats) : i), group, attempts: 0, firstSend: -1 };
  });
  const q = new EventQueue<Ev>(); const lat = () => rng.lognormal(Math.log(v.latencyMedianMs), v.latencySigma);
  const delivered = new Float64Array(n).fill(-1); let r429 = 0, transient = 0, requests = 0, failed = 0, events = 0, last = 0;
  const glob = pl.rateLimits.filter(l => l.scope === 'global' || l.scope === 'per_user').map(l => l.limit / l.windowSec).sort((a, b) => a - b)[0] ?? 30;
  let nextIdx = 0, tokenAt = 0;
  const send = (m: Msg, t: number) => { requests++; m.attempts++; if (m.firstSend < 0) m.firstSend = t; q.push(t + lat() / 2, { k: 'arrive', m }); };
  const startNext = (t: number) => {                 // naive and paced: a pool of C workers
    if (nextIdx >= n) return; const m = msgs[nextIdx++];
    if (strategy === 'paced') { tokenAt = Math.max(tokenAt, t) + 1000 / (glob * v.safety); send(m, tokenAt); } else send(m, t);
  };
  // per_chat_queue: a local mirror of the chat- and group-scoped windows (stretched by 1/safety) plus global pacing at the
  // tightest account-wide limit. Messages wait per chat without blocking other chats; retries are re-planned too.
  const chatScoped = pl.rateLimits.filter(l => l.scope === 'per_chat' || l.scope === 'per_group').map(l => ({ ...l, windowSec: l.windowSec / v.safety }));
  const mirror = new Windows(chatScoped);
  const spacing = Math.max(0, ...pl.rateLimits.filter(l => !chatScoped.some(c => c.scope === l.scope)).map(l => l.windowSec * 1000 / l.limit / v.safety));
  let lastGlobal = -Infinity;
  const plan = (m: Msg, t: number) => {
    let at = Math.max(mirror.nextFree(m, t), lastGlobal + spacing);
    for (let f = mirror.nextFree(m, at); f > at; f = mirror.nextFree(m, at)) at = f;
    lastGlobal = at; mirror.take(m, at); send(m, at);
  };
  if (strategy === 'per_chat_queue') {
    const pq = new EventQueue<Msg>(); msgs.forEach(m => pq.push(0, m));
    for (let x = pq.pop(); x; x = pq.pop()) {
      const free = mirror.nextFree(x.e, x.t);
      if (free > x.t) { pq.push(free, x.e); continue; }
      plan(x.e, x.t);
    }
  } else for (let i = 0; i < C; i++) startNext(0);
  for (let e = q.pop(); e; e = q.pop()) {
    events++; const { t } = e; const m = e.e.m;
    if (e.e.k === 'arrive') {
      let code = 200, retry = 0;
      if (rng.bernoulli(v.transientErrorRate)) code = 500;
      else { const free = server.nextFree(m, t); if (free > t) { code = 429; retry = Math.max(1, Math.ceil((free - t) / 1000)) * v.retryAfterMultiplier; } else server.take(m, t); }
      q.push(t + lat() / 2, { k: 'resp', m, code, retry });
    } else if (e.e.k === 'resp') {
      if (e.e.code === 200) { delivered[m.id] = t; last = Math.max(last, t); if (strategy !== 'per_chat_queue') startNext(t); continue; }
      if (e.e.code === 429) r429++; else transient++;
      if (m.attempts >= v.maxRetries) { failed++; if (strategy !== 'per_chat_queue') startNext(t); continue; }
      const wait = e.e.code === 429 ? e.e.retry! * 1000 : 1000 * 2 ** (m.attempts - 1);
      q.push(t + wait, { k: 'send', m });
    } else if (strategy === 'per_chat_queue') plan(m, t); else send(m, t);
  }
  const delays: number[] = []; delivered.forEach(d => { if (d >= 0) delays.push(d / 1000); });
  const ok = delays.length;
  return {
    delays: delivered, events,
    metrics: {
      makespan_s: last / 1000, throughput_per_s: ok / Math.max(1e-9, last / 1000), http_429: r429, rate_limit_ratio: r429 / Math.max(1, requests),
      transient_errors: transient, failed, delivered: ok, p95_delay_s: ok ? quantile(delays, 0.95) : 0, p50_delay_s: ok ? quantile(delays, 0.5) : 0,
      requests, cost_usd: requests * pl.costPerRequestUsd,
    },
  };
}

// ---------- Human campaign: synthetic population responding over days ----------

const stimulusOf = (I: Record<string, any>, extra: Partial<Stimulus> = {}): Stimulus => ({
  topic: (I.topic ?? 'pets') as Topic, lang: I.lang ?? 'ar', solicited: I.solicited ?? true, perDay: I.perDay ?? 1,
  familiarity: I.familiarity ?? 0.3, asksPersonalData: !!I.asksPersonalData, priceUsd: I.priceUsd, quality: I.quality ?? 0.6, ...extra,
});
const interested = (p: Person, topic: Topic, thr: number) => p.interests[topic] >= thr;

export const humanCampaign: LabModel = {
  id: 'human_campaign', title: { ar: 'حملة على جمهور افتراضي', en: 'Campaign on a virtual audience' }, needsPlatform: false,
  method: 'Agent-based simulation of a synthetic population (traits drawn from explicit distributions) receiving messages over several days. Each response is a logistic (random-utility) choice with labelled coefficients: attention as a limited budget, relevance, trust, language match, frequency fatigue, privacy cost and spam reporting. People who report spam leave. No language model plays the people.',
  params: () => ({ ...POPULATION_PARAMS, ...RESPONSE_PARAMS }),
  metrics: {
    act_rate: { ar: 'نسبة من تفاعلوا', en: 'Share who acted', better: 'higher' },
    open_rate: { ar: 'نسبة الفتح', en: 'Open rate', better: 'higher' },
    spam_rate: { ar: 'بلاغات إزعاج لكل رسالة', en: 'Spam reports per message', better: 'lower' },
    retained: { ar: 'نسبة من بقوا', en: 'Share retained', better: 'higher' },
    shares_per_100: { ar: 'مشاركات لكل 100', en: 'Shares per 100 people', better: 'higher' },
    paid_rate: { ar: 'نسبة الدفع', en: 'Share who paid', better: 'higher' },
    acts_per_1k_msgs: { ar: 'تفاعلات لكل 1000 رسالة', en: 'Actions per 1,000 messages', better: 'higher' },
  },
  run: ({ inputs: I, v, rng }) => {
    const n: number = I.population ?? 1000, days: number = I.days ?? 7, s = stimulusOf(I);
    const pop = makePopulation(n, rng, v);
    const target = I.targeting === 'interested' ? pop.filter(p => interested(p, s.topic, I.interestThreshold ?? 0.15)) : pop;
    const left = new Uint8Array(n), acted = new Uint8Array(n), paid = new Uint8Array(n);
    let msgs = 0, opened = 0, spam = 0, shares = 0, acts = 0, events = 0;
    for (let d = 0; d < days; d++) for (const p of target) {
      if (left[p.id]) continue;
      for (let k = 0; k < s.perDay; k++) {
        msgs++; events++; const r = respond(p, s, v, rng, I.othersPerDay ?? 20);
        if (r.opened) opened++; if (r.acted) { acts++; acted[p.id] = 1; } if (r.shared) shares++; if (r.paid) paid[p.id] = 1;
        if (r.reportedSpam) { spam++; left[p.id] = 1; break; }
      }
    }
    const T = Math.max(1, target.length), sum = (a: Uint8Array) => a.reduce((x, y) => x + y, 0);
    return { events, metrics: {
      targeted: target.length, messages: msgs, act_rate: sum(acted) / T, open_rate: opened / Math.max(1, msgs), spam_rate: spam / Math.max(1, msgs),
      retained: 1 - sum(left) / T, shares_per_100: 100 * shares / T, paid_rate: sum(paid) / T, acts_per_1k_msgs: 1000 * acts / Math.max(1, msgs),
    } };
  },
  validation: ['Run the same message to a consented, opted-in audience segment and record opens, actions and spam reports or leaves; compare with the predicted intervals.', 'Calibrate openBase, actBase and spamBase with calibrate() on those observations before trusting absolute rates; relative comparisons are more robust than absolute ones.'],
  limitations: ['Coefficients are literature-shaped priors, not fitted to this audience until calibrated.', 'People are independent apart from sharing; social influence beyond sharing is not modelled.', 'Absolute rates are far less reliable than differences between arms under common random numbers.'],
};

// ---------- Propagation: sharing through a social graph ----------

const PROPAGATION_PARAMS: ParamSet = {
  graphM: P(3, 'estimated', { range: [2, 6], note: 'edges added per new node in the preferential-attachment graph' }),
  exposurePerShare: P(0.25, 'estimated', { range: [0.05, 0.6], note: 'chance a contact actually sees a share' }),
};

export const propagation: LabModel = {
  id: 'propagation', title: { ar: 'انتشار عبر شبكة اجتماعية', en: 'Spread through a social network' }, needsPlatform: false,
  method: 'Independent-cascade spread (Kempe, Kleinberg and Tardos 2003) over a Barabási–Albert preferential-attachment graph of the synthetic population. Each exposed person responds with the choice model; a share exposes each contact with probability exposurePerShare × organicReachFactor (the platform amplification, which is unknown and swept).',
  params: pl => ({ ...POPULATION_PARAMS, ...RESPONSE_PARAMS, ...PROPAGATION_PARAMS, organicReachFactor: pl?.params.organicReachFactor ?? P(1, 'unknown', { range: [0.2, 3] }) }),
  metrics: {
    reach_rate: { ar: 'نسبة من وصلهم', en: 'Share reached', better: 'higher' },
    act_rate: { ar: 'نسبة من تفاعلوا', en: 'Share who acted', better: 'higher' },
    spam_reports: { ar: 'بلاغات الإزعاج', en: 'Spam reports', better: 'lower' },
    depth: { ar: 'عمق الانتشار', en: 'Cascade depth', better: 'higher' },
  },
  run: ({ inputs: I, v, rng }) => {
    const n: number = I.population ?? 2000, s = stimulusOf(I, { solicited: true }), pop = makePopulation(n, rng, v);
    const adj = preferentialAttachment(n, Math.max(1, Math.round(v.graphM)), rng);
    const seeds: number[] = I.seedStrategy === 'hubs' ? [...pop.keys()].sort((a, b) => adj[b].length - adj[a].length).slice(0, I.seeds ?? 20) : Array.from({ length: I.seeds ?? 20 }, () => rng.int(n));
    const exposed = new Uint8Array(n); let frontier = [...new Set(seeds)]; frontier.forEach(i => exposed[i] = 1);
    let acted = 0, spam = 0, depth = 0, events = 0; const pShare = Math.min(1, v.exposurePerShare * v.organicReachFactor);
    while (frontier.length && depth < 30) {
      const next: number[] = [];
      for (const u of frontier) {
        events++; const r = respond(pop[u], { ...s, familiarity: depth ? 0.7 : s.familiarity }, v, rng, I.othersPerDay ?? 20);
        if (r.acted) acted++; if (r.reportedSpam) spam++;
        if (r.shared) for (const w of adj[u]) if (!exposed[w] && rng.bernoulli(pShare)) { exposed[w] = 1; next.push(w); }
      }
      frontier = next; if (next.length) depth++;
    }
    const reached = exposed.reduce((a, b) => a + b, 0);
    return { events, metrics: { reach_rate: reached / n, reached, act_rate: acted / n, spam_reports: spam, depth } };
  },
  validation: ['Track a consented referral link or invite code and count real joins per generation; compare reach and depth with the prediction.'],
  limitations: ['Real networks have communities and homophily that a preferential-attachment graph lacks.', 'Platform amplification (organicReachFactor) is proprietary and only swept across a wide range.'],
};

// ---------- Content launch on a feed platform (X, TikTok, Instagram, YouTube ...) ----------

const LAUNCH_DEFAULTS: Record<string, ParamSet> = {
  x: {
    followerReach: P(0.04, 'estimated', { range: [0.01, 0.15], note: 'share of followers who see a given post' }),
    discoveryMedian: P(100, 'unknown', { range: [5, 2000], note: 'impressions to non-followers per post; set by a proprietary ranking system' }),
  },
  tiktok: {
    followerReach: P(0.08, 'estimated', { range: [0.02, 0.3] }),
    discoveryMedian: P(300, 'unknown', { range: [20, 20000], note: 'For You distribution is proprietary' }),
  },
};
const LAUNCH_COMMON: ParamSet = {
  discoverySigma: P(1.2, 'estimated', { range: [0.6, 2], note: 'heavy tail of per-post discovery' }),
  followConversion: P(0.04, 'estimated', { range: [0.01, 0.1], note: 'non-followers who follow after acting' }),
};

export const contentLaunch: LabModel = {
  id: 'content_launch', title: { ar: 'إطلاق محتوى على منصة', en: 'Content launch on a platform' }, needsPlatform: true,
  method: 'Daily agent-based simulation of a creator account. Each post reaches a share of followers plus a heavy-tailed number of non-followers (discovery, scaled by the unknown organicReachFactor). Viewers are drawn from the synthetic population and respond with the choice model, including frequency fatigue. Posts beyond the platform\'s per-account cap are refused, as the platform would. Acting non-followers may follow; followers who report spam unfollow.',
  params: pl => ({ ...POPULATION_PARAMS, ...RESPONSE_PARAMS, ...LAUNCH_COMMON, ...(LAUNCH_DEFAULTS[pl?.id ?? 'x'] ?? LAUNCH_DEFAULTS.x), ...(pl?.params ?? {}) }),
  metrics: {
    followers_end: { ar: 'المتابعون في النهاية', en: 'Followers at end', better: 'higher' },
    engagement_rate: { ar: 'نسبة التفاعل للمشاهدات', en: 'Engagement per impression', better: 'higher' },
    engaged_people: { ar: 'أشخاص تفاعلوا', en: 'People who engaged', better: 'higher' },
    spam_per_1k: { ar: 'بلاغات لكل 1000 مشاهدة', en: 'Spam reports per 1,000 views', better: 'lower' },
    rejected_posts: { ar: 'منشورات رفضتها المنصة', en: 'Posts refused by the platform', better: 'lower' },
  },
  run: ({ inputs: I, v, rng, platform }) => {
    const poolN: number = I.audience ?? 5000, days: number = I.days ?? 14, perDay: number = I.postsPerDay ?? 2;
    const pop = makePopulation(poolN, rng, v); const s = stimulusOf(I, { solicited: true, perDay });
    const followers = new Set<number>(); for (let i = 0; i < Math.min(I.startFollowers ?? 200, poolN); i++) followers.add(rng.int(poolN));
    const cap = (platform?.rateLimits ?? []).filter(l => l.scope === 'per_user' && l.windowSec >= 86400).map(l => l.limit * 86400 / l.windowSec)[0] ?? Infinity;
    const engaged = new Uint8Array(poolN); let imps = 0, acts = 0, spam = 0, rejected = 0, events = 0;
    for (let d = 0; d < days; d++) {
      const posts = Math.min(perDay, cap); rejected += Math.max(0, perDay - cap);
      for (let k = 0; k < posts; k++) {
        const viewers: [number, boolean][] = [];
        for (const f of followers) if (rng.bernoulli(v.followerReach)) viewers.push([f, true]);
        const disc = Math.round(rng.lognormal(Math.log(v.discoveryMedian * v.organicReachFactor), v.discoverySigma));
        for (let j = 0; j < Math.min(disc, poolN); j++) { const i = rng.int(poolN); if (!followers.has(i)) viewers.push([i, false]); }
        for (const [i, isF] of viewers) {
          events++; imps++; const r = respond(pop[i], { ...s, familiarity: isF ? 0.6 : 0.05 }, v, rng, I.othersPerDay ?? 40);
          // In a feed, an impression is a view; `seen` here is whether it got attention at all.
          if (r.acted) { acts++; engaged[i] = 1; if (!isF && rng.bernoulli(v.followConversion)) followers.add(i); }
          if (r.reportedSpam) { spam++; if (isF) followers.delete(i); }
        }
      }
    }
    return { events, metrics: {
      followers_end: followers.size, engagement_rate: acts / Math.max(1, imps), engaged_people: engaged.reduce((a, b) => a + b, 0),
      impressions: imps, spam_per_1k: 1000 * spam / Math.max(1, imps), rejected_posts: rejected,
    } };
  },
  validation: ['Run both posting plans for two weeks each on the owner\'s own account and record followers, engagement per impression and negative feedback from the platform\'s analytics; compare with the predicted intervals.', 'Use the platform\'s own analytics to calibrate followerReach; discovery cannot be calibrated from one account and stays uncertain.'],
  limitations: ['Ranking and recommendation behaviour is proprietary; discovery is a wide unknown range, and conclusions that flip across it are reported as inconclusive.', 'The account-level posting cap values are estimates unless marked documented.'],
};

// ---------- Combined: platform delivery + human response, e.g. a 50,000-message Telegram alert ----------

export const combinedBroadcast: LabModel = {
  id: 'combined_broadcast', title: { ar: 'تجربة مدمجة: منصة وجمهور', en: 'Combined platform and audience experiment' }, needsPlatform: true,
  method: 'The api_workload discrete-event model delivers one message to each subscriber through the platform\'s documented limits; each subscriber then responds with the choice model. Time-sensitive messages lose value with delivery delay (half-life input), so delivery strategy and targeting interact with behaviour.',
  params: pl => ({ ...POPULATION_PARAMS, ...RESPONSE_PARAMS, ...API_PARAMS, ...(pl?.params ?? {}) }),
  metrics: {
    timely_actions: { ar: 'تفاعلات في الوقت المناسب', en: 'Timely actions', better: 'higher' },
    act_rate: { ar: 'نسبة من تفاعلوا', en: 'Share who acted', better: 'higher' },
    spam_rate: { ar: 'بلاغات إزعاج لكل رسالة', en: 'Spam reports per message', better: 'lower' },
    makespan_s: { ar: 'زمن إيصال الكل (ث)', en: 'Time to deliver all (s)', better: 'lower' },
    http_429: { ar: 'رفض بسبب الحد (429)', en: 'Rate-limit refusals (429)', better: 'lower' },
  },
  run: ctx => {
    const { inputs: I, v, rng } = ctx; const n: number = I.subscribers ?? 50000, s = stimulusOf(I, { solicited: true });
    const pop = makePopulation(n, rng, v);
    const target = I.targeting === 'interested' ? pop.filter(p => interested(p, s.topic, I.interestThreshold ?? 0.15)) : pop;
    const d = simulateDelivery({ ...ctx, inputs: { events: target.length, strategy: I.strategy, concurrency: I.concurrency } });
    const half = (I.halfLifeMin ?? 30) * 60; let acted = 0, timely = 0, spam = 0;
    target.forEach((p, i) => {
      if (d.delays[i] < 0) return;
      const r = respond(p, s, v, rng, I.othersPerDay ?? 20);
      if (r.reportedSpam) spam++;
      if (r.acted) { acted++; if (rng.bernoulli(0.5 ** (d.delays[i] / 1000 / half))) timely++; }
    });
    return { events: d.events + target.length, metrics: {
      targeted: target.length, timely_actions: timely, act_rate: acted / Math.max(1, target.length), spam_rate: spam / Math.max(1, d.metrics.delivered),
      makespan_s: d.metrics.makespan_s, http_429: d.metrics.http_429, failed: d.metrics.failed, delivered: d.metrics.delivered,
    } };
  },
  validation: ['On the next real alert to opted-in subscribers, log delivery time per message, 429s, opens and actions; compare timely actions with the predicted interval.'],
  limitations: ['Combines the limitations of both component models.', 'Assumes every subscriber opted in, as the platform rules require.'],
};

export const MODELS: Record<string, LabModel> = Object.fromEntries([apiWorkload, humanCampaign, propagation, contentLaunch, combinedBroadcast].map(m => [m.id, m]));
export function registerModel(m: LabModel) { MODELS[m.id] = m; }

/** Actions a spec plans, checked against each platform's documented or estimated rules. */
export function compliance(platformId: string | undefined, actions: string[], budgetUsd = 0) {
  const pl = platformId ? PLATFORMS[platformId] : undefined; const out: { action: string; rule: string; text: string; status: string; source?: string }[] = [];
  for (const a of actions) {
    if (['create_fake_accounts', 'bypass_limits', 'scrape_without_permission', 'mass_unsolicited'].includes(a)) out.push({ action: a, rule: 'lab_policy', text: 'The lab never plans fake accounts, limit bypasses, unauthorised scraping or unsolicited mass messages.', status: 'policy' });
    for (const r of pl?.rules ?? []) if (r.forbids && (r.forbids === a || (r.forbids === 'paid_at_zero_budget' && a === 'paid_feature' && budgetUsd <= 0))) out.push({ action: a, rule: r.id, text: r.text, status: r.status, source: r.source });
  }
  return out;
}
export { TOPICS };
