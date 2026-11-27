#!/usr/bin/env bash
# Puts Cloudflare Access (Zero Trust, free for up to 50 users) in front of the engine, allowing only OWNER_EMAIL
# (plus per-run service tokens for the scheduled runners), and gives the Worker what it needs to verify Access
# tokens itself. Idempotent. Needs: OWNER_EMAIL, and an API token with Access: Apps and Policies Edit,
# Access: Organizations Read and Access: Service Tokens Edit. Without them it explains what is missing and exits 0
# (passkey sign-in still protects everything).
set -euo pipefail
: "${W:=npx --yes wrangler@3.99.0}"
A="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/access"
api() { curl -sS -H "authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' "$@"; }
if [ -z "${OWNER_EMAIL:-}" ]; then echo "::warning::Cloudflare Access not configured: add an OWNER_EMAIL repository secret to enable it."; exit 0; fi
org=$(api "$A/organizations")
team=$(jq -r '.result.auth_domain // empty' <<<"$org")
if [ -z "$team" ]; then
  echo "::warning::Cloudflare Access not configured: Zero Trust is not set up on this account yet, or the API token lacks Access permissions. $(jq -c '.errors' <<<"$org")"
  exit 0
fi
host="${ENGINE_URL#https://}"
app=$(api "$A/apps" | jq -c '.result[]? | select(.name=="Invention OS")' | head -1)
if [ -z "$app" ]; then
  app=$(api -X POST "$A/apps" --data "$(jq -nc --arg d "$host" '{name:"Invention OS",type:"self_hosted",domain:$d,session_duration:"720h",app_launcher_visible:false,http_only_cookie_attribute:true,same_site_cookie_attribute:"lax",enable_binding_cookie:false}')" | jq -c .result)
  echo "Access application created for $host"
fi
app_id=$(jq -r .id <<<"$app"); aud=$(jq -r .aud <<<"$app")
[ -n "$app_id" ] && [ "$app_id" != null ] || { echo "::error::could not create the Access application"; exit 1; }
pols=$(api "$A/apps/$app_id/policies")
if ! jq -e '.result[]? | select(.name=="Owner only")' >/dev/null <<<"$pols"; then
  api -X POST "$A/apps/$app_id/policies" --data "$(jq -nc --arg e "$OWNER_EMAIL" '{name:"Owner only",decision:"allow",precedence:1,include:[{email:{email:$e}}]}')" >/dev/null
fi
if ! jq -e '.result[]? | select(.name=="Scheduled runners")' >/dev/null <<<"$pols"; then
  api -X POST "$A/apps/$app_id/policies" --data '{"name":"Scheduled runners","decision":"non_identity","precedence":2,"include":[{"any_valid_service_token":{}}]}' >/dev/null
fi
printf '%s' "$team" | $W secret put ACCESS_TEAM_DOMAIN >/dev/null
printf '%s' "$aud" | $W secret put ACCESS_AUD >/dev/null
printf '%s' "$OWNER_EMAIL" | $W secret put OWNER_EMAIL >/dev/null
echo "Cloudflare Access: on ($team), only the owner's email may sign in"
echo "ACCESS_ON=1" >> "${GITHUB_ENV:-/dev/null}"
