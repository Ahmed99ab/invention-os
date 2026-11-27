# Free AI options (to verify before enabling)

Written from prior knowledge; free tiers and terms change often. Nothing here is enabled except Workers AI.

| Option | Why consider it | Watch out for |
|---|---|---|
| Cloudflare Workers AI (enabled) | Runs inside the Worker, no key, daily free allocation, several open models (reasoning, large, medium, small) | Small allocation; weaker than frontier models at critique and strict JSON |
| Google Gemini API free tier | Strong reasoning; Najda already uses Gemini | Free-tier prompts may be used to improve Google's products: only for missions without private data |
| Groq free tier | Fast open models (Llama, Qwen, etc.) | Rate limits; Najda found Llama's Arabic weak |
| OpenRouter free models | Many open models behind one key | Low daily request caps without credit |
| GitHub Models | Free with a GitHub account, usable from Actions | Intended for prototyping; tight rate limits |
| Cerebras / Mistral free tiers | Fast inference, generous trials | Terms vary; check data use |

How to add one: put its key in Cloudflare secrets (e.g. `wrangler secret put GROQ_API_KEY`) and add an entry to
`MODEL_POOL`, e.g. `[{"id":"groq-llama","kind":"openai","baseUrl":"https://api.groq.com/openai/v1","model":"...","keyEnv":"GROQ_API_KEY","price":[0,0],"tier":"large","family":"groq"}]`.
A price of `[0,0]` is your statement that it is free; anything else is blocked at budget 0.
