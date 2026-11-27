// The lab's acceptance experiments, as data. scripts/lab-demo.ts runs them; the tests run small versions.
import type { ExperimentSpec } from './experiment.js';

export const ACCEPTANCE: Record<string, ExperimentSpec> = {
  human: {
    title: 'Daily frequency: one message a day versus four',
    hypothesis: { text: 'Sending four messages a day instead of one to an opted-in Arabic pet-lovers audience increases the share of people who act at least once over 14 days.', metric: 'act_rate', treatment: 'four_a_day', control: 'one_a_day', direction: 'higher', minEffect: 0.03 },
    model: 'human_campaign', seed: 11,
    base: { population: 1000, days: 14, topic: 'pets', lang: 'ar', solicited: true, quality: 0.6, familiarity: 0.3 },
    arms: [{ name: 'one_a_day', inputs: { perDay: 1 } }, { name: 'four_a_day', inputs: { perDay: 4 } }],
  },
  telegram: {
    title: '50,000-message Telegram broadcast: naive workers versus a per-chat queue',
    hypothesis: { text: 'A client that mirrors Telegram\'s documented limits (per-chat queue) gets far fewer 429 refusals than 30 naive concurrent workers when delivering 50,000 messages to opted-in users.', metric: 'http_429', treatment: 'per_chat_queue', control: 'naive', direction: 'lower', minEffect: 0.5, relative: true },
    model: 'api_workload', platform: 'telegram', seed: 21,
    base: { events: 50000, concurrency: 30 },
    arms: [{ name: 'naive', inputs: { strategy: 'naive' } }, { name: 'paced', inputs: { strategy: 'paced' } }, { name: 'per_chat_queue', inputs: { strategy: 'per_chat_queue' } }],
    replications: { min: 5, max: 10 }, sensitivity: { replications: 3 }, budget: { maxMs: 300_000, maxEvents: 200_000_000 },
  },
  x: {
    title: 'X: three posts a day versus twenty',
    hypothesis: { text: 'On X, posting 20 times a day instead of 3 grows followers more over 14 days.', metric: 'followers_end', treatment: 'twenty_a_day', control: 'three_a_day', direction: 'higher', minEffect: 10 },
    model: 'content_launch', platform: 'x', seed: 31,
    base: { days: 14, audience: 5000, startFollowers: 200, topic: 'pets', lang: 'ar', quality: 0.6 },
    arms: [{ name: 'three_a_day', inputs: { postsPerDay: 3 } }, { name: 'twenty_a_day', inputs: { postsPerDay: 20 }, actions: ['bulk_unsolicited'] }],
  },
  tiktok: {
    title: 'TikTok: Arabic captions versus English for a Saudi audience',
    hypothesis: { text: 'For a mostly Arabic-speaking Saudi audience, Arabic captions get more engagement per impression than English captions.', metric: 'engagement_rate', treatment: 'arabic', control: 'english', direction: 'higher', minEffect: 0.2, relative: true },
    model: 'content_launch', platform: 'tiktok', seed: 41,
    base: { days: 14, audience: 5000, startFollowers: 200, postsPerDay: 1, topic: 'pets', quality: 0.6 },
    arms: [{ name: 'english', inputs: { lang: 'en' } }, { name: 'arabic', inputs: { lang: 'ar' } }],
  },
  combined: {
    title: 'Combined: a lost-cat alert to 50,000 Telegram subscribers',
    hypothesis: { text: 'Sending a time-sensitive alert only to interested subscribers through a per-chat queue produces more timely actions than blasting everyone with naive workers.', metric: 'timely_actions', treatment: 'targeted_queue', control: 'blast_naive', direction: 'higher', minEffect: 0.05, relative: true },
    model: 'combined_broadcast', platform: 'telegram', seed: 51,
    base: { subscribers: 50000, topic: 'pets', lang: 'ar', quality: 0.7, familiarity: 0.5, halfLifeMin: 30, concurrency: 30 },
    arms: [{ name: 'blast_naive', inputs: { strategy: 'naive', targeting: 'all' } }, { name: 'targeted_queue', inputs: { strategy: 'per_chat_queue', targeting: 'interested' } }],
    replications: { min: 5, max: 10 }, sensitivity: { replications: 3 }, budget: { maxMs: 300_000, maxEvents: 200_000_000 },
  },
};
