#!/usr/bin/env bash
# Daily health report: Cloudflare token expiry, scheduler, mission progress with real measured numbers, lab queue
# and cost. Writes the GitHub job summary; when the token expires within 3 days, opens (or updates) an issue with the
# renewal steps. Runs as the narrow "ci" identity. Never prints secrets.
set -euo pipefail
. scripts/cf-env.sh >/dev/null
out=${GITHUB_STEP_SUMMARY:-/dev/stdout}
v=$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" https://api.cloudflare.com/client/v4/user/tokens/verify 2>/dev/null \
  || curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/tokens/verify" 2>/dev/null || echo '{"result":{"status":"could not verify"}}')
exp=$(jq -r '.result.expires_on // empty' <<<"$v"); status=$(jq -r '.result.status' <<<"$v")
days=""; [ -n "$exp" ] && days=$(( ( $(date -d "$exp" +%s) - $(date +%s) ) / 86400 ))
. scripts/machine-auth.sh ci >/dev/null
trap 'bash scripts/machine-auth.sh cleanup >/dev/null' EXIT
auth=(-H "authorization: Bearer $ENGINE_TOKEN")
[ -n "${CF_ACCESS_CLIENT_ID:-}" ] && auth+=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
# A service token created a moment ago can take a few seconds to be accepted by Access.
for i in 1 2 3 4 5 6 7 8; do curl -fsS "${auth[@]}" "$ENGINE_URL/api/state" -o /tmp/state.json 2>/dev/null && break || sleep 5; done
[ -s /tmp/state.json ] || { echo "::error::could not read /api/state as the ci identity"; exit 1; }
curl -fsS "${auth[@]}" "$ENGINE_URL/api/ticker" -o /tmp/ticker.json || echo '{}' > /tmp/ticker.json
unauth=$(curl -s -o /dev/null -w '%{http_code}' "$ENGINE_URL/api/state")
# Cloudflare's own counters for the free daily limits (D1 rows read: 5,000,000; Workers requests: 100,000).
top_queries() {
  local cf=https://api.cloudflare.com/client/v4 id q
  id=$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$cf/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database?name=invention-engine" 2>/dev/null | jq -r '.result[0].uuid // empty') || true
  q=$(jq -n --arg a "$CLOUDFLARE_ACCOUNT_ID" --arg d "$(date -u +%F)T00:00:00Z" --arg id "$id" '{query: "query($a:String!,$d:Time!,$id:String!){viewer{accounts(filter:{accountTag:$a}){d1QueriesAdaptiveGroups(limit:8,filter:{datetime_geq:$d,databaseId:$id},orderBy:[sum_rowsRead_DESC]){count sum{rowsRead} dimensions{query}}}}}", variables: {a: $a, d: $d, id: $id}}')
  curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' "$cf/graphql" --data "$q" 2>/dev/null \
    | jq -r '.data.viewer.accounts[0].d1QueriesAdaptiveGroups[]? | "  - \(.sum.rowsRead) rows, \(.count) runs: \(.dimensions.query[0:160])"' 2>/dev/null || echo "  not readable with this token"
}
daily_usage() {
  local cf=https://api.cloudflare.com/client/v4 id d q
  id=$(curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" "$cf/accounts/$CLOUDFLARE_ACCOUNT_ID/d1/database?name=invention-engine" 2>/dev/null | jq -r '.result[0].uuid // empty') || true
  d=$(date -u +%F)
  q=$(jq -n --arg a "$CLOUDFLARE_ACCOUNT_ID" --arg d "$d" --arg id "$id" '{query: "query($a:String!,$d:Date!,$id:String!){viewer{accounts(filter:{accountTag:$a}){d1AnalyticsAdaptiveGroups(limit:1,filter:{date:$d,databaseId:$id}){sum{rowsRead rowsWritten}} workersInvocationsAdaptive(limit:1,filter:{date:$d}){sum{requests}}}}}", variables: {a: $a, d: $d, id: $id}}')
  curl -fsS -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H 'content-type: application/json' "$cf/graphql" --data "$q" 2>/dev/null \
    | jq -r '.data.viewer.accounts[0] | "D1 rows read \(.d1AnalyticsAdaptiveGroups[0].sum.rowsRead // "?") of 5000000, rows written \(.d1AnalyticsAdaptiveGroups[0].sum.rowsWritten // "?") of 100000; Workers requests \(.workersInvocationsAdaptive[0].sum.requests // "?") of 100000"' 2>/dev/null || echo "not readable with this token"
}
{
  echo "## Invention OS health $(date -u +%Y-%m-%dT%H:%MZ)"
  echo "- Cloudflare token: $status; expires ${exp:-never}${days:+ (in $days days)}"
  echo "- Scheduler: $(jq -r '"\(.scheduler) · runs \(.runs) · last \(.last_run) · next \(.next_run)"' /tmp/ticker.json)"
  echo "- Unauthenticated /api/state answers: $unauth (must not be 200)"
  echo "- Access lock: $([ -n "${CF_ACCESS_CLIENT_ID:-}" ] && echo on || echo 'off (OWNER_EMAIL secret missing)')"
  echo "- Free daily limits used today (UTC): $(daily_usage)"
  echo "- Heaviest database queries today (rows read):"; top_queries
  jq -r '
    "### Mission: \(.mission.title // "none")",
    "- Status \(.mission.status // "-") · cycle \(.mission.cycle // 0) · project \(.mission.project_id // "-")",
    "- Claims: " + ([.claims[]?.status] | group_by(.) | map("\(.[0]) \(length)") | join(", ")),
    "- Verified claims with a fetched verbatim quote: \([.claims[]? | select(.status=="verified" and .quote != null)] | length)",
    "- Hypotheses: " + ([.hypotheses[]?.status] | group_by(.) | map("\(.[0]) \(length)") | join(", ")),
    "- Experiments: " + ([.experiments[]? | "\(.kind)/\(.status)"] | group_by(.) | map("\(.[0]) \(length)") | join(", ")),
    "- Open gaps: \([.gaps[]? | select(.status=="open")] | length) · sources fetched: \(.sources | length? // 0)",
    "- Model calls: \(.costs.total.calls // 0) · spend: $\(.costs.total.usd // 0)",
    "- Pending approvals: \([.approvals[]? | select(.status=="pending")] | length)",
    "#### Top hypotheses",
    (.hypotheses // [] | sort_by(-(.scores.composite // 0)) | .[:5][] | "- [\(.status)] \(.title) (score \(.scores.composite // "-"))"),
    "#### Latest verified claims",
    (.claims // [] | map(select(.status=="verified")) | .[-5:][] | "- \(.text)"),
    "#### Recent engine decisions",
    (.decisions // [] | .[-8:][] | "- \(.agent): \(.action) — \(.rationale[:160])")
  ' /tmp/state.json
  # Every other active mission, briefly: where its pipeline is and what the engine last decided.
  for mid in $(jq -r '.missions[]? | select(.status=="active") | .id' /tmp/state.json | tail -n +2); do
    curl -fsS "${auth[@]}" "$ENGINE_URL/api/state?mission=$mid" -o /tmp/m.json 2>/dev/null || continue
    jq -r '
      "### Mission: \(.mission.title // "-") (\(.mission.id))",
      "- Cycle \(.mission.cycle // 0) · claims \(.claims | length? // 0) · hypotheses: " + ([.hypotheses[]?.status] | group_by(.) | map("\(.[0]) \(length)") | join(", ")) + " · experiments: " + ([.experiments[]? | "\(.kind)/\(.status)"] | group_by(.) | map("\(.[0]) \(length)") | join(", ")),
      (.decisions // [] | .[-5:][] | "- \(.agent): \(.action) — \(.rationale[:160])")
    ' /tmp/m.json
  done
} | tee -a "$out"
if [ -n "$days" ] && [ "$days" -le 3 ] && [ -n "${GH_TOKEN:-}" ]; then
  body="The Cloudflare API token used by deploys and scheduled jobs expires on $exp (in $days days). Renew it:

1. https://dash.cloudflare.com/profile/api-tokens → Create Token → Custom token.
2. Permissions (the trimmed set, see docs/SECURITY.md#token-renewal).
3. Set an expiry (for example 90 days) and create it.
4. Replace the CLOUDFLARE_API_TOKEN secret: https://github.com/${GITHUB_REPOSITORY}/settings/secrets/actions/CLOUDFLARE_API_TOKEN
5. Delete the old token in Cloudflare. The next daily health run confirms the new expiry and closes this issue."
  n=$(gh issue list --state open --search "Cloudflare token expires" --json number -q '.[0].number' || true)
  if [ -n "$n" ]; then gh issue comment "$n" --body "$body"; else gh issue create --title "Cloudflare token expires in $days days" --body "$body"; fi
elif [ -n "$days" ] && [ -n "${GH_TOKEN:-}" ]; then
  for n in $(gh issue list --state open --search "Cloudflare token expires" --json number -q '.[].number' || true); do gh issue close "$n" --comment "Token now expires $exp."; done
fi
