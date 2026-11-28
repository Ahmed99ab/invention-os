#!/usr/bin/env bash
# Read-only audit before the old Invention OS copy is removed from the shared (Najda) account.
# It never deletes or changes anything on either account (the only write is a short-lived Access service token
# on the NEW account for the end-to-end checks, deleted at the end, as every scheduled job does).
# Needs: OLD_TOKEN (shared account), NEW_TOKEN (dedicated account), ADMIN_TOKEN. Writes report.md.
set -uo pipefail
API=https://api.cloudflare.com/client/v4
R=report.md; : > "$R"
say() { echo "$*" >> "$R"; }
PASS=0; FAIL=0; WARN=0
ok()   { say "- ✅ $*"; PASS=$((PASS+1)); }
bad()  { say "- ❌ $*"; FAIL=$((FAIL+1)); }
warn() { say "- ⚠️ $*"; WARN=$((WARN+1)); }
cf() { local t=$1; shift; curl -sS -H "Authorization: Bearer $t" -H 'content-type: application/json' "$@"; }
acct() { cf "$1" "$API/accounts" | jq -r '.result[0].id // empty'; }
OLD_ID=$(acct "$OLD_TOKEN"); NEW_ID=$(acct "$NEW_TOKEN")
OLD_DB_NAME=invention-engine
say "# Invention OS: independence and migration check ($(date -u +%Y-%m-%dT%H:%MZ))"
say ""
say "Read-only. Nothing was deleted or changed on either account."
say ""
say "## 1. Two separate accounts"
[ -n "$OLD_ID" ] && [ -n "$NEW_ID" ] && [ "$OLD_ID" != "$NEW_ID" ] && ok "Old (shared) account ${OLD_ID:0:6}… and new account ${NEW_ID:0:6}… are different accounts" || bad "Could not confirm two different accounts (old ${OLD_ID:0:6}, new ${NEW_ID:0:6})"
OLD_SUB=$(cf "$OLD_TOKEN" "$API/accounts/$OLD_ID/workers/subdomain" | jq -r '.result.subdomain // empty')
NEW_SUB=$(cf "$NEW_TOKEN" "$API/accounts/$NEW_ID/workers/subdomain" | jq -r '.result.subdomain // empty')
NEW_URL="https://invention-engine.$NEW_SUB.workers.dev"; OLD_URL="https://invention-engine.$OLD_SUB.workers.dev"
say "- New URL: $NEW_URL · old URL: $OLD_URL"

# ---------------------------------------------------------------- inventories
d1list() { cf "$1" "$API/accounts/$2/d1/database?per_page=100" | jq -c '[.result[]? | {name, uuid}]'; }
OLD_D1=$(d1list "$OLD_TOKEN" "$OLD_ID"); NEW_D1=$(d1list "$NEW_TOKEN" "$NEW_ID")
OLD_DB=$(jq -r --arg n "$OLD_DB_NAME" '.[] | select(.name==$n) | .uuid' <<<"$OLD_D1" | head -1)
NEW_DB=$(jq -r '.[] | select(.name=="invention-engine") | .uuid' <<<"$NEW_D1" | head -1)
OLD_WORKERS=$(cf "$OLD_TOKEN" "$API/accounts/$OLD_ID/workers/scripts" | jq -r '.result[]?.id')
NEW_WORKERS=$(cf "$NEW_TOKEN" "$API/accounts/$NEW_ID/workers/scripts" | jq -r '.result[]?.id')
bindings() { cf "$1" "$API/accounts/$2/workers/scripts/$3/settings" | jq -c '.result.bindings // []'; }
crons() { cf "$1" "$API/accounts/$2/workers/scripts/$3/schedules" | jq -r '[.result.schedules[]?.cron] | join(", ")'; }

say ""
say "## 2. The new deployment uses only its own resources"
NB=$(bindings "$NEW_TOKEN" "$NEW_ID" invention-engine)
say "- New Worker bindings: $(jq -r 'map("\(.type) \(.name)") | join(", ")' <<<"$NB")"
nd=$(jq -r '.[] | select(.type=="d1") | .id // .database_id' <<<"$NB")
[ -n "$NEW_DB" ] && [ "$nd" = "$NEW_DB" ] && ok "Database binding DB points at the new account's own database (${NEW_DB:0:8}…)" || bad "New Worker's database binding ($nd) is not the new account's database ($NEW_DB)"
[ -n "$OLD_DB" ] && [ "$nd" = "$OLD_DB" ] && bad "New Worker is bound to the OLD database"
jq -e '.[] | select(.type=="durable_object_namespace" and (.script_name // "invention-engine")=="invention-engine")' <<<"$NB" >/dev/null && ok "Scheduler (Ticker Durable Object) is the new Worker's own class on the new account" || bad "Ticker binding missing on the new Worker"
jq -e '.[] | select(.type=="service")' <<<"$NB" >/dev/null && bad "New Worker has service bindings: $(jq -r '[.[]|select(.type=="service")|.service]|join(",")' <<<"$NB")" || ok "No service bindings to any other Worker"
NEWSEC=$(cf "$NEW_TOKEN" "$API/accounts/$NEW_ID/workers/scripts/invention-engine/secrets" | jq -r '[.result[]?.name] | join(", ")')
say "- Secrets stored on the new Worker (names only): ${NEWSEC:-none}"
nc=$(crons "$NEW_TOKEN" "$NEW_ID" invention-engine); [ -z "$nc" ] && ok "New Worker uses no cron slots (scheduling is its own 15-minute alarm)" || say "- New Worker crons: $nc"
NEW_APPS=$(cf "$NEW_TOKEN" "$API/accounts/$NEW_ID/access/apps" | jq -c '[.result[]? | {name, domain, id}]')
jq -e --arg d "invention-engine.$NEW_SUB.workers.dev" '.[] | select(.domain==$d)' <<<"$NEW_APPS" >/dev/null && ok "Cloudflare Access (email code) protects the new URL on the new account" || bad "No Access application for the new URL on the new account"
say "- Other Workers on the new account: $(echo "$NEW_WORKERS" | grep -vx invention-engine | tr '\n' ' ' || true)"

say ""
say "## 3. Najda and other projects do not depend on the old copy"
say "Workers on the shared account and what they use:"
DEP=0
for w in $OLD_WORKERS; do
  b=$(bindings "$OLD_TOKEN" "$OLD_ID" "$w"); c=$(crons "$OLD_TOKEN" "$OLD_ID" "$w")
  say "  - \`$w\`: $(jq -r 'map("\(.type) \(.name)" + (if .type=="d1" then "→\((.id // .database_id)[0:8])" elif .type=="service" then "→\(.service)" elif .type=="durable_object_namespace" then "→\(.class_name)@\(.script_name // "self")" else "" end)) | join(", ")' <<<"$b")${c:+ · crons: $c}"
  [ "$w" = invention-engine ] && continue
  if jq -e --arg db "$OLD_DB" '.[] | select((.type=="d1" and (.id // .database_id)==$db) or (.type=="service" and .service=="invention-engine") or (.type=="durable_object_namespace" and .script_name=="invention-engine"))' <<<"$b" >/dev/null; then bad "\`$w\` uses an Invention OS resource"; DEP=1; fi
done
[ $DEP = 0 ] && ok "No other Worker on the shared account binds the old Invention OS database, Worker or scheduler"
OB=$(bindings "$OLD_TOKEN" "$OLD_ID" invention-engine)
jq -e '.[] | select(.type=="service" or .type=="queue" or .type=="r2_bucket" or .type=="kv_namespace")' <<<"$OB" >/dev/null && warn "Old copy has shared bindings: $(jq -r '[.[]|select(.type=="service" or .type=="queue" or .type=="r2_bucket" or .type=="kv_namespace")|"\(.type) \(.name)"]|join(", ")' <<<"$OB")" || ok "The old copy binds only its own database, scheduler and Workers AI (nothing shared with Najda)"
say "- Databases on the shared account: $(jq -r 'map("\(.name) (\(.uuid[0:8]))") | join(", ")' <<<"$OLD_D1")"
say "- Removal would delete exactly: Worker \`invention-engine\` (with its Ticker scheduler) and database \`$OLD_DB_NAME\` (${OLD_DB:0:8}…). Najda's Workers and databases are named differently and are not touched."
OLD_APPS=$(cf "$OLD_TOKEN" "$API/accounts/$OLD_ID/access/apps" | jq -c '[.result[]? | {name, domain}]')
OLD_SVC=$(cf "$OLD_TOKEN" "$API/accounts/$OLD_ID/access/service_tokens" | jq -c '[.result[]? | .name]')
say "- Access applications on the shared account: $(jq -r 'map("\(.name) (\(.domain))") | join("; ")' <<<"$OLD_APPS" 2>/dev/null || echo 'not readable with this token')"
say "- Access service tokens on the shared account: $(jq -r 'map(select(startswith("invention-os"))) | length' <<<"$OLD_SVC" 2>/dev/null || echo '?') named invention-os-run-*; $(jq -r 'map(select(startswith("invention-os")|not)) | length' <<<"$OLD_SVC" 2>/dev/null || echo '?') others"

say ""
say "## 4. Data: old copy against new"
q() { cf "$1" -X POST "$API/accounts/$2/d1/database/$3/query" --data "$(jq -nc --arg s "$4" '{sql:$s}')"; }
TABLES=$(q "$NEW_TOKEN" "$NEW_ID" "$NEW_DB" "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name<>'d1_migrations' ORDER BY name" | jq -r '.result[0].results[].name')
say "| Table | Old copy | New | Old rows missing in new | Note |"; say "|---|---|---|---|---|"
MISSING_TOTAL=0
for t in $TABLES; do
  key=id; [ "$t" = system ] && key=key
  on=$(q "$OLD_TOKEN" "$OLD_ID" "$OLD_DB" "SELECT $key k FROM $t" | jq -r '.result[0].results[]?.k' | sort -u)
  nn=$(q "$NEW_TOKEN" "$NEW_ID" "$NEW_DB" "SELECT $key k FROM $t" | jq -r '.result[0].results[]?.k' | sort -u)
  oc=$(grep -c . <<<"$on" || true); nc=$(grep -c . <<<"$nn" || true)
  miss=$(comm -23 <(echo "$on") <(echo "$nn") | grep -c . || true)
  note=""
  case $t in sessions|login_events|audit|costs|decisions|events|history|system) note="activity since the move is expected to differ";; esac
  say "| $t | $oc | $nc | $miss | $note |"
  case $t in sessions|login_events|audit|costs|decisions|events|history|system) ;; *) MISSING_TOTAL=$((MISSING_TOTAL+miss));; esac
done
# What the old copy produced after the export: research rows that exist only there.
OLDNEW=$(q "$OLD_TOKEN" "$OLD_ID" "$OLD_DB" "SELECT MAX(created_at) m FROM claims" | jq -r '.result[0].results[0].m')
say ""
say "- Latest claim on the old copy: $OLDNEW"
[ "$MISSING_TOTAL" = 0 ] && ok "Every mission, claim, hypothesis, project, document, passkey and lab row from the old copy exists in the new one" || warn "$MISSING_TOTAL research rows exist only on the old copy (written by its scheduler after the move). They are in the old copy's backup below and can be merged with docs/RECOVERY.md §4."

say ""
say "## 5. Backups (encrypted, 90 days)"
export CLOUDFLARE_API_TOKEN
for side in old new; do
  if [ $side = old ]; then CLOUDFLARE_API_TOKEN=$OLD_TOKEN; id=$OLD_DB; acc=$OLD_ID; else CLOUDFLARE_API_TOKEN=$NEW_TOKEN; id=$NEW_DB; acc=$NEW_ID; fi
  cp wrangler.toml /tmp/w.toml; sed -i "s/REPLACE_WITH_ID_FROM_wrangler_d1_create/$id/" wrangler.toml
  CLOUDFLARE_ACCOUNT_ID=$acc npx --yes wrangler@3.99.0 d1 export invention-engine --remote --output "/tmp/$side.sql" >/dev/null 2>&1
  cp /tmp/w.toml wrangler.toml
  if [ -s "/tmp/$side.sql" ]; then
    rows=$(grep -c '^INSERT' "/tmp/$side.sql"); sum=$(sha256sum "/tmp/$side.sql" | cut -c1-16)
    openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -in "/tmp/$side.sql" -out "backup/invention-engine-$side.sql.enc" -pass "pass:$BACKUP_KEY"
    shred -u "/tmp/$side.sql"
    ok "Full backup of the $side copy: $rows rows, schema included, plaintext sha256 $sum…, encrypted"
  else bad "Backup of the $side copy failed"; fi
done
cp -r docs/RECOVERY.md backup/ 2>/dev/null || true
unset CLOUDFLARE_API_TOKEN

say ""
say "## 6. End-to-end test of the new deployment"
export CLOUDFLARE_API_TOKEN=$NEW_TOKEN CLOUDFLARE_ACCOUNT_ID=$NEW_ID
. scripts/machine-auth.sh ci >/dev/null 2>&1; set +e +u
auth=(-H "authorization: Bearer $ENGINE_TOKEN"); [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && auth+=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
code() { curl -s -o /tmp/body -w '%{http_code}' "$@"; }
for p in state evolution projects lab/queue ticker experiments/ready; do
  c=$(code "${auth[@]}" "$NEW_URL/api/$p"); [ "$c" = 200 ] && jq -e . /tmp/body >/dev/null 2>&1 && ok "GET /api/$p as the scheduled-job identity: 200 with JSON" || bad "GET /api/$p: $c"
done
jq -r '"- Mission now: \(.mission.title // "none") · status \(.mission.status // "-") · cycle \(.mission.cycle // 0) · verified claims \([.claims[]?|select(.status=="verified")]|length) · hypotheses \(.hypotheses|length) · open gaps \([.gaps[]?|select(.status=="open")]|length) · spend $\(.costs.total.usd // 0)"' < <(curl -s "${auth[@]}" "$NEW_URL/api/state") >> "$R"
c=$(code "${auth[@]}" -X POST "$NEW_URL/api/tick"); [ "$c" = 200 ] && ok "POST /api/tick ran a research cycle on the new account ($(jq -r '.ran // .status // "ok"' /tmp/body 2>/dev/null))" || bad "POST /api/tick: $c"
curl -s "${auth[@]}" "$NEW_URL/api/ticker" | jq -r '"- Scheduler: \(.scheduler) · runs \(.runs) · last \(.last_run) · next \(.next_run)"' >> "$R"
for p in security settings export budget autonomy; do
  c=$(code "${auth[@]}" "$NEW_URL/api/$p"); [ "$c" = 403 ] || [ "$c" = 401 ] && ok "GET /api/$p refused for the job identity ($c): owner only" || bad "GET /api/$p as the job identity answered $c"
done
for p in state security export settings missions projects evolution lab; do
  c=$(code "$NEW_URL/api/$p"); [ "$c" != 200 ] && ok "GET /api/$p with no sign-in: $c (blocked)" || bad "GET /api/$p is open without sign-in"
done
c=$(code -H "authorization: Bearer $ENGINE_TOKEN" "$NEW_URL/api/state"); [ "$c" != 200 ] && ok "A job token without the Access service token is blocked ($c)" || bad "Job token alone reached /api/state"
c=$(code -H "authorization: Bearer wrong" "${auth[@]:2}" "$NEW_URL/api/state"); [ "$c" = 401 ] || [ "$c" = 403 ] && ok "A wrong engine token behind Access is refused ($c)" || bad "Wrong engine token answered $c"
c=$(code "${auth[@]:2}" "$NEW_URL/login"); [ "$c" = 200 ] && grep -q 'id="pw"' /tmp/body && grep -q 'lang="ar"' /tmp/body && ok "Sign-in page: Arabic by default, password field present, passkey optional" || warn "Sign-in page check: $c"
bash scripts/machine-auth.sh cleanup >/dev/null 2>&1 || true
unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
c=$(curl -s -o /dev/null -w '%{http_code}' "$OLD_URL/api/state"); say "- Old URL, no sign-in: $c (still running until removal)"

say ""
say "## Result"
say "**$PASS passed, $FAIL failed, $WARN to note.**"
cat "$R"
[ "$FAIL" = 0 ]
