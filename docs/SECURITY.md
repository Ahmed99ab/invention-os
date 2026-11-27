# Security, setup and recovery

Invention OS is private, and only the owner should ever reach it. This page explains how that is enforced, what the
owner sets up once, and how to recover access.

## Layers

| Layer | What it does | Where |
|---|---|---|
| Private repository | Source code, missions and imported material live only in a private GitHub repo. No workflow has permission to change repository settings or visibility. | GitHub |
| Cloudflare Access | Only the owner's email (verified by one-time PIN, or by Google/GitHub with their MFA) reaches the hostname. | `scripts/cf-access.sh` |
| Access token check in the Worker | Every request must carry a valid Access token: signed by the account's team, the right audience, not expired, and the owner's email. Requests that skip Access are refused and logged. | `src/security/auth.ts verifyAccess` |
| Password (primary) | The owner signs in with a strong password from any browser. It must be at least 12 characters; long passphrases are encouraged. It is stored only as a salted PBKDF2-SHA256 hash (100,000 iterations, the Workers maximum). There is no registration: the first password needs the setup token. Changing it needs the current password and signs out other password sessions. | `src/security/auth.ts` |
| Passkeys (optional) | A signed-in owner can also add Face ID, Touch ID, Windows Hello or a security key from Security. Passkeys are never required. | `src/security/auth.ts` |
| Sessions | Kept on the server, 30 days maximum and 7 days idle. The cookie is `__Host-`, HttpOnly, Secure and SameSite=Strict. Every session can be listed and revoked from any device. | `sessions` table |
| Rate limiting and lockout | 10 failed attempts per address per hour locks that address for an hour. 30 failed password attempts per hour from all addresses together pause password sign-in for an hour. The owner is alerted. | `Security.fail`, `passwordLogin` |
| Suspicious sign-in alerts | A sign-in from a new country or a new device is logged and sent to the owner's Telegram, if notifications are set up. | `Security.newSession` |
| Audit log | Every sign-in attempt, passkey change, session revoke, autonomy or budget change and evolution action is recorded. | `login_events`, `audit` |
| Cross-site protection | POSTs from another origin are refused. Pages carry CSP, HSTS, frame-ancestors none, nosniff and no-referrer. | Worker |
| Machine identities | Scheduled jobs use narrow tokens: `runner` for evolution and `ci` for smoke tests, prototypes and starting missions. Each run also gets an Access service token that is deleted when the run ends. None of these can reach security, autonomy, budgets, approvals or the emergency stop. | `MACHINE_ROUTES` |
| Evolution limits | The evolution engine can only change free-model routing, bounded strategy parameters and short agent instructions. Its classifier and policy are code it cannot modify. Architecture, permissions and spending always need the owner. | `src/evolution/policy.ts` |
| Data minimisation | Confidential missions (the default) never use model providers outside the owner's Cloudflare account. When confidentiality is off, emails, numbers and credentials are removed from prompts. Research APIs receive keyword queries only. | `src/security/redact.ts` |
| Encryption | All traffic is HTTPS. D1 is encrypted at rest by Cloudflare. Backups are additionally encrypted with AES-256 before they leave Cloudflare. Session tokens and recovery codes are stored only as hashes. | |
| Secrets | Secrets live only in GitHub Actions secrets and Cloudflare Worker secrets, never in code. | |
| Patches | Dependabot watches dependencies and Actions. Patch updates that pass the full test suite and `npm audit` are merged automatically; larger updates wait for the owner. | `.github/workflows/security-patches.yml` |

## Setup

The owner does these once. Everything else is automated.

1. **Create the private repository.** Go to https://github.com/new, enter the name `invention-os`, choose
   **Private**, leave the "Initialize" boxes unchecked and create it.
2. **Cloudflare API token.** Go to https://dash.cloudflare.com/profile/api-tokens, choose **Create Token**, then
   **Edit Cloudflare Workers** (Use template). Add these permissions:
   - Account · D1 · Edit
   - Account · Workers AI · Read
   - Account · Access: Apps and Policies · Edit
   - Account · Access: Organizations, Identity Providers, and Groups · Read
   - Account · Access: Service Tokens · Edit

   Then choose Continue, Create, and copy the token.
3. **Turn on Zero Trust (free).** Go to https://one.dash.cloudflare.com/, pick a team name, and choose the **Free**
   plan (up to 50 users, $0). Cloudflare may ask for a payment card to activate the free plan; it is not charged.
4. **Repository secrets.** Open the repo, then Settings → Secrets and variables → Actions → New repository secret:
   - `CLOUDFLARE_API_TOKEN`: the token from step 2.
   - `ADMIN_TOKEN`: a long random setup key, e.g. from https://www.random.org/strings/ or `openssl rand -hex 32`.
     Keep a copy in a password manager. It is needed once to create your password, and it encrypts the backups.
   - `OWNER_EMAIL`: the email you will sign in with through Cloudflare Access.
   - Optional: `PATENTSVIEW_API_KEY`, a free key from https://patentsview-support.atlassian.net/servicedesk/customer/portals.
     It turns on patent prior-art checks.
5. **First sign-in** (after the first deploy). Open the app URL from the deploy summary, pass the Cloudflare Access
   email code, enter the setup token once, and choose your password. **Save the 10 recovery codes** somewhere off the
   device: a password manager, or a printed copy.
6. **Install the app.**
   - iPhone (Safari): Share → Add to Home Screen.
   - Android (Chrome): ⋮ → Install app.
   - Computer (Chrome or Edge): the install icon in the address bar.
7. **Other devices.** Sign in with your password on any computer or phone. Security lists every session and can sign
   any of them out. Adding a passkey there is optional.

## Token renewal

The Cloudflare API token is the only long-lived credential the automation holds. It cannot renew itself: that would
need the "API Tokens: Edit" permission, which could mint any token, so it is deliberately not granted.

- The **Daily health report** workflow checks the token's expiry every day.
- 3 days before it expires, the workflow opens a GitHub issue with these steps, and closes the issue after renewal.

**Steps** (about 3 minutes):
1. Open https://dash.cloudflare.com/profile/api-tokens and choose **Create Token** → **Create Custom Token**.
2. Add only these permissions. This is the trimmed set: the Workers template's KV, R2, Pages, Routes, Builds and Tail
   permissions are not used.
   - Account · Workers Scripts · Edit (deploy, Worker secrets, rollback)
   - Account · D1 · Edit (schema, backups)
   - Account · Workers AI · Read (model catalogue for the evolution radar)
   - Account · Access: Service Tokens · Edit (a service token per scheduled run, deleted afterwards)
   - Account · Access: Apps and Policies · Read. Use **Edit** only for the first deploy after `OWNER_EMAIL` is
     added, when the Access application is created.
   - Account · Access: Organizations, Identity Providers, and Groups · Read
   - Account · Account Settings · Read, and User · Memberships · Read (to find the account)
3. Under Account Resources, choose your account only. Set a TTL, for example 90 days, then Continue and Create.
4. Replace the secret: https://github.com/Ahmed99ab/invention-os/settings/secrets/actions/CLOUDFLARE_API_TOKEN
5. In Cloudflare, delete the old token. Then run **Actions → Daily health report → Run workflow** to confirm the new
   expiry.

## Recovery

- **Lost one device:** on another signed-in device, open Security and revoke that device's passkey and sessions.
- **Forgot the password:** open `/login`, choose "Forgot your password? Use a recovery code" and set a new one.
  Every other session is signed out. Each code
  works once. Afterwards, generate new codes in Security.
- **Lost the recovery codes too:**
  1. Sign in to Cloudflare, which is protected by its own account security.
  2. Open Workers & Pages → D1 → `invention-engine` → Console and run
     `DELETE FROM system WHERE key='auth:password'; UPDATE passkeys SET revoked_at = datetime('now');`.
  3. Open `/login` and set a new password with `ADMIN_TOKEN`. If needed, rotate it first in the GitHub secret, then redeploy.
- **Lost access to the Access email:** in the Zero Trust dashboard, edit the "Invention OS" application's "Owner only"
  policy to your new email, and update the `OWNER_EMAIL` secret.
- Keep 2-factor authentication (ideally a passkey) on both the GitHub and Cloudflare accounts: they hold ultimate
  control.

## Restore a backup

1. Download the artifact from Actions → "Daily encrypted backup".
2. Derive the key: `key=$(printf %s backup-key | openssl dgst -sha256 -hmac "$ADMIN_TOKEN" -hex | sed 's/^.*= //')`
3. Decrypt: `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in invention-engine.sql.enc -out db.sql -pass "pass:$key"`
4. Load it into an empty database: `npx wrangler@3.99.0 d1 execute invention-engine --remote --file db.sql`.
   Alternatively, use D1 Time Travel for point-in-time restore over recent days.

## What has been tested

`test/engine.test.ts` covers:
- every GET and POST API route, and the dashboard, without credentials, with a forged session, with the static
  token, and with a made-up bearer: all are refused
- wrong-scope machine tokens
- cross-site POSTs
- the setup token after setup
- revoked sessions and passkeys
- reuse of a recovery code
- revoking the last passkey
- lockout after repeated failures
- suspicious sign-in detection
- Cloudflare Access tokens that are missing, from the wrong email, with the wrong audience, expired, or signed with
  the wrong key
- confidential missions and redaction

The passkey ceremony was also run against the Worker in workerd, Cloudflare's runtime. Each deploy repeats the
unauthenticated and wrong-scope checks against the live URL.
