#!/usr/bin/env bash
# Machine identity for a scheduled runner. Source it: `. scripts/machine-auth.sh runner|ci`, and run
# `bash scripts/machine-auth.sh cleanup` at the end of the job (always).
# - ENGINE_TOKEN: the narrow scoped token (HMAC of ADMIN_TOKEN); ADMIN_TOKEN itself is then removed from the env.
# - When Cloudflare Access protects the engine: a service token created for this run only, deleted at the end,
#   so no long-lived machine credential exists anywhere.
set -euo pipefail
api() { curl -fsS -H "authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' "$@"; }
if [ "${1:-}" = cleanup ]; then
  . scripts/cf-env.sh >/dev/null
  [ -f /tmp/svc_token_id ] && api -X DELETE "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access/service_tokens/$(cat /tmp/svc_token_id)" >/dev/null && echo "run service token deleted"
  exit 0
fi
scope="${1:?scope: runner, ci, kernel or verifier}"
label=$(case "$scope" in runner) echo evolution-runner;; kernel) echo kernel-runner;; verifier) echo verification-runner;; *) echo ci-runner;; esac)
ENGINE_TOKEN=$(printf '%s' "$label" | openssl dgst -sha256 -hmac "$ADMIN_TOKEN" -hex | sed 's/^.*= //')
echo "::add-mask::$ENGINE_TOKEN"; export ENGINE_TOKEN; unset ADMIN_TOKEN
. scripts/cf-env.sh
if api "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access/apps" 2>/dev/null | jq -e '.result[]? | select(.name=="Invention OS")' >/dev/null; then
  t=$(api -X POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access/service_tokens" --data "{\"name\":\"invention-os-run-${GITHUB_RUN_ID:-local}\",\"duration\":\"8760h\"}")
  CF_ACCESS_CLIENT_ID=$(jq -r .result.client_id <<<"$t"); CF_ACCESS_CLIENT_SECRET=$(jq -r .result.client_secret <<<"$t")
  jq -r .result.id <<<"$t" > /tmp/svc_token_id
  echo "::add-mask::$CF_ACCESS_CLIENT_SECRET"; export CF_ACCESS_CLIENT_ID CF_ACCESS_CLIENT_SECRET
  echo "Cloudflare Access: using a service token for this run only"
  # A new service token takes a few seconds to be accepted at the edge; wait for it so runners never parse a login page.
  for i in $(seq 1 24); do
    c=$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $ENGINE_TOKEN" -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" "$ENGINE_URL/api/state")
    [ "$c" = 200 ] && break; sleep 5
  done
fi
