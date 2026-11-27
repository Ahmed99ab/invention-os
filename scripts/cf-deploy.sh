#!/usr/bin/env bash
# One-command deploy to Cloudflare's free tier. Idempotent: safe to run on every push.
# Needs CLOUDFLARE_API_TOKEN and ADMIN_TOKEN in the environment (GitHub Actions secrets).
set -euo pipefail
. scripts/cf-env.sh
: "${ADMIN_TOKEN:?Add an ADMIN_TOKEN secret (your dashboard password) to this repository.}"
if [ -z "$WORKERS_SUBDOMAIN" ]; then
  echo "::error::This Cloudflare account has no workers.dev subdomain yet. Open Cloudflare dashboard > Workers & Pages once (it asks you to pick one), then re-run this workflow."
  exit 1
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
$W d1 execute "$DB" --remote --file schema.sql

echo "== Worker (engine + API + dashboard + 15-minute schedule)"
$W deploy
printf '%s' "$ADMIN_TOKEN" | $W secret put ADMIN_TOKEN >/dev/null

echo "== Smoke test against $ENGINE_URL"
auth=(-H "authorization: Bearer $ADMIN_TOKEN" -H "content-type: application/json")
for i in 1 2 3 4 5 6; do curl -fsS "${auth[@]}" "$ENGINE_URL/api/state" -o /tmp/state.json && break || sleep 5; done
if [ "$(jq '.missions | length' /tmp/state.json)" = "0" ]; then
  echo "creating the first mission"
  curl -fsS "${auth[@]}" -X POST "$ENGINE_URL/api/missions" --data @missions/telegram-acquisition.json >/dev/null
fi
curl -fsS "${auth[@]}" -X POST "$ENGINE_URL/api/tick" --data '{"limit":2}' | tee /tmp/tick.json
curl -fsS "${auth[@]}" "$ENGINE_URL/api/state" -o /tmp/state.json
curl -fsS -o /dev/null -w "dashboard HTTP %{http_code}\n" "$ENGINE_URL/"
calls=$(jq '.costs.total.calls' /tmp/state.json); cycle=$(jq '.mission.cycle' /tmp/state.json)
models=$(jq -r '[.routes.models[]?.id] | join(", ")' /tmp/state.json)
errors=$(jq -r '[.decisions[]? | select(.action|test("error|fallback|paused")) | "\(.action): \(.rationale)"] | .[:5] | join("\n")' /tmp/state.json)
{
  echo "## Invention OS deployed"
  echo ""
  echo "**URL:** $ENGINE_URL (sign in with your ADMIN_TOKEN)"
  echo ""
  echo "- Mission cycle: $cycle · real model calls so far: $calls"
  echo "- Models in the pool: $models"
  [ -n "$errors" ] && { echo "- Recent engine notes:"; echo '```'; echo "$errors"; echo '```'; }
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/stdout}"
