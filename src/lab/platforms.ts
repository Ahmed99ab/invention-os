// Platform models ("digital twins" of the documented behaviour of each platform's API and rules).
// Each value says where it comes from. 'documented' values cite the official page and are re-checked by the
// research engine (a verbatim quote must be found there) before they count as verified; the evolution radar
// watches these pages and flags a model for review when a page changes. Ranking and feed algorithms are not
// public: they are 'unknown' and modelled only as wide ranges, never as knowledge.
import { P, type ParamSet } from './params.js';

export interface RateLimit { scope: 'global' | 'per_chat' | 'per_group' | 'per_user' | 'per_app_day'; limit: number; windowSec: number; status: 'verified' | 'documented' | 'calibrated' | 'estimated' | 'unknown'; source?: string; quote?: string }
export interface PlatformModel {
  id: string; name: string; docs: string[];
  rateLimits: RateLimit[];
  params: ParamSet;                       // latency, errors, reach and other behaviour
  rules: { id: string; text: string; status: 'documented' | 'estimated'; source?: string; quote?: string; forbids?: string }[];
  costPerRequestUsd: number;              // 0 for free APIs
}

const TG = 'https://core.telegram.org/bots/faq';
const common = (): ParamSet => ({
  latencyMedianMs: P(150, 'estimated', { range: [60, 600] }),
  latencySigma: P(0.5, 'estimated', { range: [0.3, 1] }),
  transientErrorRate: P(0.003, 'estimated', { range: [0.0005, 0.02] }),
  organicReachFactor: P(1, 'unknown', { range: [0.2, 3], note: 'feed/ranking amplification is proprietary; modelled as a wide range' }),
});

export const PLATFORMS: Record<string, PlatformModel> = {
  telegram: {
    id: 'telegram', name: 'Telegram (Bot API)', docs: [TG, 'https://core.telegram.org/bots/api', 'https://core.telegram.org/bots'],
    rateLimits: [
      { scope: 'per_chat', limit: 1, windowSec: 1, status: 'documented', source: TG, quote: 'avoid sending more than one message per second' },
      { scope: 'per_group', limit: 20, windowSec: 60, status: 'documented', source: TG, quote: 'not be able to send more than 20 messages per minute' },
      { scope: 'global', limit: 30, windowSec: 1, status: 'documented', source: TG, quote: 'more than ~30 users per second' },
    ],
    params: { ...common(), latencyMedianMs: P(120, 'estimated', { range: [50, 500] }) },
    rules: [
      { id: 'no_bot_initiation', text: "Bots can't initiate conversations with users; a user must message the bot or add it to a group first.", status: 'documented', source: 'https://core.telegram.org/bots', quote: "Bots can't initiate conversations with users", forbids: 'unsolicited_dm' },
      { id: 'retry_after', text: 'Exceeding limits returns error 429 with retry_after seconds.', status: 'documented', source: 'https://core.telegram.org/bots/api' },
      { id: 'paid_broadcast', text: 'Higher broadcast throughput is available only as a paid feature (Telegram Stars).', status: 'documented', source: TG, forbids: 'paid_at_zero_budget' },
    ],
    costPerRequestUsd: 0,
  },
  whatsapp: {
    id: 'whatsapp', name: 'WhatsApp Business (Cloud API)', docs: ['https://developers.facebook.com/docs/whatsapp/messaging-limits', 'https://developers.facebook.com/docs/whatsapp/cloud-api/overview'],
    rateLimits: [
      { scope: 'per_app_day', limit: 250, windowSec: 86400, status: 'estimated', source: 'https://developers.facebook.com/docs/whatsapp/messaging-limits', quote: 'starting tier for business-initiated conversations; tiers rise with quality (verify: Meta revised tiers in 2025)' },
      { scope: 'global', limit: 80, windowSec: 1, status: 'estimated', source: 'https://developers.facebook.com/docs/whatsapp/cloud-api/overview' },
    ],
    params: common(),
    rules: [{ id: 'templates_outside_window', text: 'Business-initiated messages outside the customer service window must use approved templates and may be charged.', status: 'estimated', source: 'https://developers.facebook.com/docs/whatsapp/pricing', forbids: 'paid_at_zero_budget' }],
    costPerRequestUsd: 0,
  },
  x: {
    id: 'x', name: 'X (API v2)', docs: ['https://docs.x.com/x-api/fundamentals/rate-limits', 'https://developer.x.com/en/developer-terms/policy'],
    rateLimits: [
      { scope: 'per_user', limit: 17, windowSec: 86400, status: 'estimated', source: 'https://docs.x.com/x-api/fundamentals/rate-limits', quote: 'free-tier post creation limit; varies by access tier, verify' },
      { scope: 'per_app_day', limit: 500, windowSec: 86400 * 30, status: 'estimated', source: 'https://docs.x.com/x-api/fundamentals/rate-limits' },
    ],
    params: { ...common(), organicReachFactor: P(1, 'unknown', { range: [0.1, 5] }) },
    rules: [{ id: 'automation_rules', text: 'Automated bulk or duplicate posting and unsolicited automated mentions or replies are restricted by X automation rules.', status: 'estimated', source: 'https://help.x.com/en/rules-and-policies/x-automation', forbids: 'bulk_unsolicited' }],
    costPerRequestUsd: 0,
  },
  tiktok: {
    id: 'tiktok', name: 'TikTok (Content Posting API)', docs: ['https://developers.tiktok.com/doc/content-posting-api-get-started', 'https://developers.tiktok.com/doc/tiktok-api-v2-rate-limit'],
    rateLimits: [
      { scope: 'per_user', limit: 6, windowSec: 60, status: 'estimated', source: 'https://developers.tiktok.com/doc/tiktok-api-v2-rate-limit' },
      { scope: 'per_user', limit: 15, windowSec: 86400, status: 'estimated', source: 'https://developers.tiktok.com/doc/content-posting-api-get-started', quote: 'daily post cap per creator account; verify' },
    ],
    params: { ...common(), organicReachFactor: P(1, 'unknown', { range: [0.1, 10], note: 'For You feed distribution is proprietary' }) },
    rules: [{ id: 'audit_required', text: 'Unaudited API clients can only post privately until the app passes TikTok review.', status: 'estimated', source: 'https://developers.tiktok.com/doc/content-posting-api-get-started' }],
    costPerRequestUsd: 0,
  },
  instagram: {
    id: 'instagram', name: 'Instagram (Graph API)', docs: ['https://developers.facebook.com/docs/instagram-platform/content-publishing', 'https://developers.facebook.com/docs/graph-api/overview/rate-limiting'],
    rateLimits: [
      { scope: 'per_user', limit: 50, windowSec: 86400, status: 'estimated', source: 'https://developers.facebook.com/docs/instagram-platform/content-publishing', quote: 'API-published posts per 24 hours; verify current value' },
      { scope: 'per_user', limit: 200, windowSec: 3600, status: 'estimated', source: 'https://developers.facebook.com/docs/graph-api/overview/rate-limiting' },
    ],
    params: common(), rules: [], costPerRequestUsd: 0,
  },
  facebook: {
    id: 'facebook', name: 'Facebook (Pages / Graph API)', docs: ['https://developers.facebook.com/docs/graph-api/overview/rate-limiting'],
    rateLimits: [{ scope: 'per_user', limit: 200, windowSec: 3600, status: 'estimated', source: 'https://developers.facebook.com/docs/graph-api/overview/rate-limiting' }],
    params: common(), rules: [], costPerRequestUsd: 0,
  },
  youtube: {
    id: 'youtube', name: 'YouTube (Data API v3)', docs: ['https://developers.google.com/youtube/v3/getting-started', 'https://developers.google.com/youtube/v3/determine_quota_cost'],
    rateLimits: [{ scope: 'per_app_day', limit: 10000, windowSec: 86400, status: 'documented', source: 'https://developers.google.com/youtube/v3/getting-started', quote: 'default quota allocation of 10,000 units per day' }],
    params: { ...common(), uploadQuotaCost: P(1600, 'estimated', { source: 'https://developers.google.com/youtube/v3/determine_quota_cost', note: 'units per upload; verify' }) },
    rules: [], costPerRequestUsd: 0,
  },
  discord: {
    id: 'discord', name: 'Discord (Bot API)', docs: ['https://discord.com/developers/docs/topics/rate-limits'],
    rateLimits: [{ scope: 'global', limit: 50, windowSec: 1, status: 'documented', source: 'https://discord.com/developers/docs/topics/rate-limits', quote: 'make up to 50 requests per second' }],
    params: common(),
    rules: [{ id: 'no_unsolicited_dm', text: 'Unsolicited direct messages from bots violate the platform rules.', status: 'estimated', source: 'https://discord.com/developers/docs/policies-and-agreements/developer-policy', forbids: 'unsolicited_dm' }],
    costPerRequestUsd: 0,
  },
  reddit: {
    id: 'reddit', name: 'Reddit (Data API)', docs: ['https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki'],
    rateLimits: [{ scope: 'global', limit: 100, windowSec: 60, status: 'documented', source: 'https://support.reddithelp.com/hc/en-us/articles/16160319875092-Reddit-Data-API-Wiki', quote: '100 queries per minute (QPM) per OAuth client id' }],
    params: common(),
    rules: [{ id: 'self_promotion', text: 'Communities restrict self-promotion and spam; moderators remove it.', status: 'estimated', source: 'https://redditinc.com/policies/reddit-rules' }],
    costPerRequestUsd: 0,
  },
};

/** New platforms are data: register a model with its documented limits and rules; nothing else changes. */
export function registerPlatform(m: PlatformModel) { PLATFORMS[m.id] = m; }
