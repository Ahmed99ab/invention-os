# Project dossier: Najda (Ahmed99ab/najda)

Read-only summary written from the repository at commit 264f5ef (27 Nov 2026). Sources are file paths in that repo.
This dossier is evidence for the engine; it is not a copy of private data (the repo holds code, not user data).

## What it is
- Najda is a PWA at najda-cats.com plus a Telegram bot @NajdaCatsBot for rescuing injured or sick street cats in Saudi Arabia. (AGENTS.md)
- Adoption mode supports free adoption ads, requests with questions, in-app chat, WhatsApp/Telegram sharing and alerts. Adoption is free only; no selling and no breeding. (AGENTS.md)

## Infrastructure
- The site runs as a Cloudflare Worker named najda with static assets. (wrangler.jsonc)
- The bot and API run as a Cloudflare Worker named najda-api from najda-worker.js. (AGENTS.md)
- The main database is Firebase Firestore, project najda-cats. (AGENTS.md)
- Bot storage uses Cloudflare D1 najda-state with tables kv, push, presence, stats and seen. (AGENTS.md, d1-schema.sql)
- Lost-cat posters are rendered with Cloudflare Browser Rendering; the free limit is 10 browser-minutes a day. (AGENTS-DETAILS.md)
- AI answers are written and reviewed by Gemini through a Saudi dialect guard; Llama models (Groq, Cloudflare) are no longer used to write answers because their Arabic is weak. (AGENTS-DETAILS.md)
- A staging bot najda-api-staging with test bot @trainnajdabot exists and is read-only to Firebase. (AGENTS.md)

## Community and growth capabilities already built
- The bot creates a t.me/+ invite link per source (bot, inline, app, keyboard, share, ask) with joinLink(env, src). (AGENTS-DETAILS.md)
- The owner's community is a Telegram group managed by the bot: posts get city hashtags, lost-cat posts are moved and turned into posters, and the bot deletes join/left/pin notices. (STATE.md, AGENTS-DETAILS.md)
- Inline mode answers @NajdaCatsBot queries with menus, adoption, clinics and questions. (AGENTS-DETAILS.md)
- The reply desk at najda-cats.com/desk lets the owner log in with his own Telegram (GramJS in the browser), lists cat questions from groups he picks, prepares answers, and never sends on its own. (AGENTS-DETAILS.md)
- Private replies from the desk end with a group invite. (AGENTS-DETAILS.md)
- The desk queues private messages with a 40s gap; PEER_FLOOD pauses 1h and FLOOD_WAIT waits. (STATE.md)
- Answer cards are 1080x1350 images with QR codes to the group and najda-cats.com. (AGENTS-DETAILS.md)
- PostHog analytics records events including community_open and tg_share_sent. (AGENTS-DETAILS.md)

## Owner rules recorded in the repo
- No fake users or fake activity. No automation that acts as a person on X, Telegram or WhatsApp. No covert bots in private groups. No scraping X. No bypassing bot checks. (AGENTS.md)
- Deploy only after the owner says "Yes, deploy". (AGENTS.md)

## Relevance to research missions
- Per-source invite links give a ready attribution mechanism: any growth experiment can get its own link and be measured by joins.
- The staging bot is an authorised test environment for bot-side experiments.
- Changes to Najda are production changes and need the owner's approval; the engine only reads.
