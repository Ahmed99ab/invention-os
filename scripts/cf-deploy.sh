#!/usr/bin/env bash
# One-command deploy to Cloudflare's free tier. Idempotent: safe to run on every push.
# Needs CLOUDFLARE_API_TOKEN and ADMIN_TOKEN in the environment (GitHub Actions secrets).
set -euo pipefail
. scripts/cf-env.sh
: "${ADMIN_TOKEN:?Add an ADMIN_TOKEN secret (your dashboard password) to this repository.}"
if [ -z "$WORKERS_SUBDOMAIN" ]; then
  # A new account has no workers.dev subdomain yet: claim one named after the platform (first free name wins).
  for name in invention-os invention-os-lab inventionos-lab "invention-os-$(openssl rand -hex 2)"; do
    if curl -fsS -X PUT -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" --data "{\"subdomain\":\"$name\"}" >/dev/null 2>&1; then
      echo "workers.dev subdomain claimed: $name"; break; fi
  done
  . scripts/cf-env.sh
  [ -n "$WORKERS_SUBDOMAIN" ] || { echo "::error::Could not set a workers.dev subdomain. Open Cloudflare dashboard > Workers & Pages once (it asks you to pick one), then re-run."; exit 1; }
fi
W="npx --yes wrangler@3.99.0"
DB=invention-engine

echo "== D1 database"
DBID=$($W d1 list --json | jq -r --arg n "$DB" '.[] | select(.name==$n) | .uuid' | head -1)
if [ -z "$DBID" ]; then
  $W d1 create "$DB" >/dev/null
  DBID=$($W d1 list --json | jq -r --arg n "$DB" '.[] | select(.name==$n) | .uuid' | head -1)
fi
sed -i "s/REPLACE_WITH_ID_FROM_wrangler_d1_create/$DBID/" wrangler.toml
# Backup before every upgrade, so accumulated knowledge survives a bad release (uploaded as a workflow artifact).
mkdir -p backups
if $W d1 export "$DB" --remote --output backups/pre-deploy.sql >/dev/null 2>&1; then
  key=$(printf '%s' backup-key | openssl dgst -sha256 -hmac "$ADMIN_TOKEN" -hex | sed 's/^.*= //')
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in backups/pre-deploy.sql -out backups/pre-deploy.sql.enc -pass "pass:$key" && shred -u backups/pre-deploy.sql
  echo "pre-deploy backup: encrypted, $(wc -c < backups/pre-deploy.sql.enc) bytes"
else echo "pre-deploy backup skipped (new or empty database)"; fi
# Schema changes are additive only (CREATE ... IF NOT EXISTS); existing rows are never dropped.
$W d1 execute "$DB" --remote --file schema.sql
# Moving accounts: load the data exported from the old account, only into a database that has no missions yet.
if [ -n "${RESTORE_SQL:-}" ] && [ -s "$RESTORE_SQL" ]; then
  n=$($W d1 execute "$DB" --remote --command "SELECT COUNT(*) AS c FROM missions" --json 2>/dev/null | sed -n '/^\[/,$p' | jq -r '.[0].results[0].c')
  if [ "$n" = 0 ]; then $W d1 execute "$DB" --remote --file "$RESTORE_SQL" >/dev/null; echo "restored data: $(grep -c '^INSERT' "$RESTORE_SQL") rows"
  else echo "::warning::restore skipped: the database already has $n missions"; fi
fi

echo "== Worker (engine + API + dashboard + 15-minute schedule)"
$W deploy
printf '%s' "$ADMIN_TOKEN" | $W secret put ADMIN_TOKEN >/dev/null
if [ -n "${GH_DISPATCH_TOKEN:-}" ]; then printf '%s' "$GH_DISPATCH_TOKEN" | $W secret put GH_DISPATCH_TOKEN >/dev/null; echo "schedule heartbeat: enabled"; else echo "schedule heartbeat: off (no GH_DISPATCH_TOKEN secret)"; fi
for k in GROQ_API_KEY GEMINI_API_KEY OPENROUTER_API_KEY; do   # free AI providers (price 0; no payment method)
  if [ -n "${!k:-}" ]; then printf '%s' "${!k}" | $W secret put "$k" >/dev/null; echo "free AI provider key $k: set"; else echo "free AI provider key $k: not set"; fi
done
if [ -n "${PATENTSVIEW_API_KEY:-}" ]; then printf '%s' "$PATENTSVIEW_API_KEY" | $W secret put PATENTSVIEW_API_KEY >/dev/null; echo "patent search: enabled"; else echo "patent search: off (no PATENTSVIEW_API_KEY secret)"; fi

if grep -q '^PAUSED = "1"' wrangler.toml; then
  # Owner pause: the Worker answers a fixed "paused" page and its scheduler deletes its own alarm; no smoke test.
  code=$(curl -s -o /dev/null -w '%{http_code}' "$ENGINE_URL/api/state"); echo "paused deploy: /api/state answers $code"; exit 0
fi
echo "== Smoke test against $ENGINE_URL"
# A release that fails its smoke test is rolled back to the previous Worker version automatically.
rollback() { echo "::error::smoke test failed, rolling back the Worker to the previous version"; $W rollback --message "automatic rollback: smoke test failed" -y || $W rollback --message "automatic rollback: smoke test failed"; exit 1; }
trap rollback ERR
# Cloudflare Access in front of the engine (owner email only), when OWNER_EMAIL and token permissions allow.
bash scripts/cf-access.sh
# The smoke test runs as the narrow "ci" machine identity, exactly like the scheduled runners, never as the owner.
( . scripts/machine-auth.sh ci
  auth=(-H "authorization: Bearer $ENGINE_TOKEN" -H "content-type: application/json")
  # A backup's D1 export makes the database answer 500 for about 20 seconds (2026-11-29: a deploy was rolled back
  # because the daily backup started during its smoke test); every smoke call rides that out.
  auth+=(--retry 6 --retry-all-errors --retry-delay 10)
  [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && auth+=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
  for i in 1 2 3 4 5 6; do curl -fsS "${auth[@]}" "$ENGINE_URL/api/state" -o /tmp/state.json && break || sleep 5; done
  jq -e '.settings' /tmp/state.json >/dev/null
  # First deployment: start the first real mission (lost-and-found cat photo matching for Najda).
  if [ "$(jq '.missions | length' /tmp/state.json)" = "0" ]; then node dist/scripts/start-mission.js missions/najda-lost-cat-matching.json imports/najda.md; fi
  curl -fsS "${auth[@]}" -X POST "$ENGINE_URL/api/tick" --data '{"limit":2}' | tee /tmp/tick.json
  curl -fsS "${auth[@]}" "$ENGINE_URL/api/state" -o /tmp/state.json
  curl -fsS "${auth[@]}" "$ENGINE_URL/api/evolution" -o /tmp/evo.json
  echo "== Scheduler"; curl -fsS "${auth[@]}" "$ENGINE_URL/api/ticker" | tee /tmp/ticker.json; echo
  # Security checks against the live deployment: no way in without credentials.
  code=$(curl -s -o /dev/null -w '%{http_code}' "$ENGINE_URL/api/state"); [ "$code" = 401 ] || [ "$code" = 302 ] || [ "$code" = 403 ] || { echo "::error::/api/state answered $code without credentials"; exit 1; }
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $ENGINE_TOKEN" -X POST "$ENGINE_URL/api/autonomy" --data '{}'); [ "$code" != 200 ] || { echo "::error::ci token reached an owner route"; exit 1; }
  echo "unauthenticated and wrong-scope requests refused"
  bash scripts/machine-auth.sh cleanup
)
trap - ERR
calls=$(jq '.costs.total.calls' /tmp/state.json); cycle=$(jq '.mission.cycle' /tmp/state.json)
models=$(jq -r '[.routes.models[]?.id] | join(", ")' /tmp/state.json)
errors=$(jq -r '[.decisions[]? | select(.action|test("error|fallback|paused")) | "\(.action): \(.rationale)"] | .[:5] | join("\n")' /tmp/state.json)
{
  echo "## Invention OS deployed"
  echo ""
  echo "**URL:** $ENGINE_URL (first visit: enter the setup token once and choose a password; afterwards sign in with the password)"
  echo ""
  echo "- Mission cycle: $cycle · real model calls so far: $calls"
  echo "- Models in the pool: $models"
  if [ -n "$errors" ]; then echo "- Recent engine notes:"; echo '```'; echo "$errors"; echo '```'; fi
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
