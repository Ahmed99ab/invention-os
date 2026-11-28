# Recovery procedure

How to get Invention OS back after data loss, a bad deploy, a lost account or a lost password. Every step runs from
GitHub Actions or a terminal with the repository's secrets; nothing depends on the Najda account.

## What exists

| Copy | Where | Kept for |
|---|---|---|
| Live database | D1 `invention-engine` on the dedicated account | permanent |
| D1 Time Travel | same database, point in time | recent days (Cloudflare free plan: 7 days) |
| Daily encrypted backup (database, repository with every branch, configuration inventory) | Actions → "Daily encrypted backup and restoration test" → artifact `invention-engine-<run>` (`invention-os-backup.tar.enc`, `.sha256`); also `invention-os-backups` repository when `BACKUP_REPO_TOKEN` is set | 90 days (artifact), permanent (repository) |
| Daily restoration test of that backup | same run → `restore-test` job and artifact `restore-test-<run>` | 90 days |
| Pre-removal backups of both copies | Actions → "Verify independence…" → artifact `independence-report` (`invention-engine-old.sql.enc`, `invention-engine-new.sql.enc`, `report.md`) | 90 days |
| Code and configuration | private repo `invention-os`, branch `main` | permanent |

Daily backups (since 2026-11-28) are a tar of `db.sql` (full SQL dump), `repo.bundle` (the whole repository) and
`config.json` (deployment inventory, secret names only), AES-256 encrypted with a key derived from the `ADMIN_TOKEN` secret.
Keep a copy of `ADMIN_TOKEN` in your password manager: without it the backups cannot be decrypted.

## 1. Decrypt a backup

```sh
key=$(printf %s backup-key | openssl dgst -sha256 -hmac "$ADMIN_TOKEN" -hex | sed 's/^.*= //')
# daily backup: a tar with db.sql, repo.bundle and config.json
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in invention-os-backup.tar.enc -pass "pass:$key" | tar -xf -
git clone repo.bundle invention-os     # the code, with every branch and its history
# older single-file backups (independence report): -in invention-engine-new.sql.enc -out db.sql
```

## 2. Undo a recent mistake (minutes to days ago)

Use D1 Time Travel, no backup needed:

```sh
npx wrangler@3.99.0 d1 time-travel info invention-engine
npx wrangler@3.99.0 d1 time-travel restore invention-engine --timestamp=2026-11-28T09:00:00Z
```

## 3. Rebuild everything on an empty or new account

1. Create a Cloudflare API token on that account (permissions in SECURITY.md → Token renewal) and save it as the
   `CLOUDFLARE_API_TOKEN_NEW` secret.
2. Decrypt the newest backup (step 1), then strip what D1 manages itself:
   `grep -v -E '_cf_|sqlite_sequence|d1_migrations' db.sql | sed -E 's/^INSERT INTO/INSERT OR REPLACE INTO/' > restore.sql`
3. Deploy and restore in one go: `RESTORE_SQL=restore.sql bash scripts/cf-deploy.sh` (with `CLOUDFLARE_API_TOKEN`,
   `ADMIN_TOKEN`, `OWNER_EMAIL`, `PATENTSVIEW_API_KEY` set). The script creates the database, loads the rows only
   into an empty database, sets the secrets, turns on Cloudflare Access for the owner's email, and arms the scheduler.
4. Run the "Health" workflow. It must show the mission numbers, the scheduler running, and 302/401 for anyone not
   signed in.

## 4. Merge rows that only exist in an older copy

If a check reports rows that are only in an old copy, load just those rows without overwriting newer ones:

```sh
grep -E '^INSERT INTO "?(missions|sources|claims|gaps|hypotheses|critiques|experiments|artifacts|bookmarks|projects|documents|connections|lab_runs|lab_observations)"? ' old.sql \
  | sed -E 's/^INSERT INTO/INSERT OR IGNORE INTO/' > merge.sql
npx wrangler@3.99.0 d1 execute invention-engine --remote --file merge.sql
```

`OR IGNORE` keeps every row already present in the live database.

## 5. Lost password

- With a recovery code: on the sign-in page, choose "Forgot your password? Use a recovery code". It sets a new
  password and signs out every other session.
- Without codes: in Cloudflare D1, run `DELETE FROM system WHERE key='auth:password'; DELETE FROM passkeys;`, then
  open the site and set up again with `ADMIN_TOKEN`. Cloudflare Access email verification still guards the page.

## 6. Lost Cloudflare login

Recover the account through Cloudflare's own account recovery for the account email. If that fails, create a new
free account and follow section 3 with the newest backup.
