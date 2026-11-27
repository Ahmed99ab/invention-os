#!/usr/bin/env bash
# Resolves the Cloudflare account and the engine URL from CLOUDFLARE_API_TOKEN alone.
# Exports CLOUDFLARE_ACCOUNT_ID, WORKERS_SUBDOMAIN, ENGINE_URL. Source it: `. scripts/cf-env.sh`
set -euo pipefail
: "${CLOUDFLARE_API_TOKEN:?Add the CLOUDFLARE_API_TOKEN secret to this repository (Settings > Secrets and variables > Actions).}"
CF_API=https://api.cloudflare.com/client/v4
cf() { curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$CF_API$1"; }
if [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  CLOUDFLARE_ACCOUNT_ID=$(cf /accounts | jq -r '.result[0].id // empty')
  [ -n "$CLOUDFLARE_ACCOUNT_ID" ] || { echo "::error::The API token cannot see any Cloudflare account. Recreate it from the 'Edit Cloudflare Workers' template."; exit 1; }
fi
export CLOUDFLARE_ACCOUNT_ID
WORKERS_SUBDOMAIN=$(cf "/accounts/$CLOUDFLARE_ACCOUNT_ID/workers/subdomain" | jq -r '.result.subdomain // empty' || true)
export WORKERS_SUBDOMAIN
export ENGINE_URL="https://invention-engine.${WORKERS_SUBDOMAIN}.workers.dev"
