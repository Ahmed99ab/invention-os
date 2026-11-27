# Backend contract for the dashboard: evolution, autonomy, settings (2026-11-27)

## Production fixture
The bundled fixture is now `{"missions":[],"mission":null,"empty":true}`. When `FIX.empty` is set, show an empty state:
- a banner saying the engine is unreachable, without "showing sample data"
- no missions

Today line 875 (`MID=S.mission.id`) would crash on this. `DEMO=1` still bundles `docs/demo-state.json` for design work.

## Settings
- `POST api/settings {ui_lang}` sets the owner's language. It applies to notifications and to everything missions write.
- `GET /api/state` returns `settings.ui_lang`.
- `GET /logout` signs out.
- Spending limits: `POST api/missions/:id/policy {budget:{usdPerDay,usdPerCycle,maxModelCallsPerCycle}, language}`. Values are validated; the call returns 400 on a bad value.

## Evolution page (التطور)
`GET api/evolution` returns:
- `autonomy`
- `config: {strategy_id, models:[{id,model,tier,replaces}]}`
- `radar`, `roadmap`, `evals`: lists of items (shape below)
- `releases: [{id, version, reason, config, evidence, status, created_at}]`, where status is `active`, `superseded` or `rolled_back`
- `audit: [{actor, action, target, detail, created_at}]`
- `last_run`
- `protected: [string]`
- `autonomous_surfaces: [string]`
- `emergency_stop`

**Items:** `{id, kind, key, title, detail, change_kind, risk, status, score, created_at, updated_at}`
- `kind` is `radar`, `proposal` or `eval`.
- `risk` is `low` or `high`.
- Proposal statuses: open, testing, adopted, rejected, awaiting_approval, approved, rolled_back, dropped.
- An eval's `detail` is `{tier, candidate:{model, score, passed, total, errors, ms, tasks:[{id, pass, note}]}, incumbent}`.

**Autonomy policy editor:**
- `POST api/autonomy` with `{model_adopt|strategy|method|feature|architecture|permission|spend: 'auto'|'approve'|'off'}`.
- `architecture`, `permission` and `spend` can never be set to `auto`. The server returns 400 if you try, so show them as locked.
- Defaults: model_adopt, strategy and method are `auto`; the rest are `approve`.

**Rollback:** `POST api/evolution/rollback {reason}`

**Approvals:** proposals with kind `evolution` come through the existing approvals list and `api/approvals/:id`.

**Emergency stop:** also halts evolution.

## New action names to translate
**Decisions:**
- `blind spot (question)`, `blind spot (assumption)`, `blind spot (opportunity)`
- `uncovered niches`
- `patent check`, `patent check unavailable`, `patent search failed`
- `method change on trial (autonomous)`
- `policy changed`

**Audit:**
- `radar findings`
- `proposal open`, `proposal awaiting_approval`, `proposal rejected`, `proposal dropped`
- `adopted`, `adopted strategy`
- `rollback`
- `evolution run`
- `autonomy policy changed`
- `method trial started`
- `approved proposal`, `rejected proposal`

## Other new fields
- Hypothesis `scores.prior_art: [{id, title, url, date, similarity}]` lists the closest patents.
- Gaps have `origin`: analysis, blind_spot, research, feasibility, contradiction or seed.
- Mission `policy.language` is `ar` or `en`.

---
# Update 2: security, projects, global budget

## Sign-in
- Sign-in is no longer the ADMIN_TOKEN form. The Worker serves its own `/login` page: passkey sign-in, a first-time setup with the setup token, and recovery codes.
- Unauthenticated page loads get a 303 redirect to `/login`. Unauthenticated API calls get 401; on a 401, please send the user to `/login`.
- `GET /logout` signs out.
- Please add `crossorigin="use-credentials"` to the manifest `<link>`. Behind Cloudflare Access, the manifest request needs the Access cookie.

## Security page (الأمان)
`GET api/security` returns:
- `sessions: [{id, device, ip, country, created_at, last_seen, passkey_id, current}]`
- `passkeys: [{id, name, created_at, last_used_at, revoked_at}]`
- `login_history: [{kind, method, ip, country, device, detail, created_at}]`
  - `kind` is one of: success, fail, lockout, suspicious, logout, passkey_added, access_denied
- `recovery_codes_left`
- `cloudflare_access: {configured, email (masked)}`
- `policy: {session_max_days, session_idle_days, failed_attempts_per_hour}`

Actions:
- `POST api/security/sessions/:id/revoke`
- `POST api/security/revoke-others` signs out every other device.
- `POST api/security/passkeys/:id/revoke` returns 409 for the last passkey.
- `POST api/security/recovery-codes` returns `{recovery_codes:[10]}`. Show them once, with a warning to store them offline.
- Adding a passkey on another device: that device opens `/login` and uses a recovery code. A signed-in device can also add a passkey for itself with the same flow as `/login`: `POST /auth/register/options {name}`, then `/auth/register/verify`. The login page script is a working reference for this.

## Projects (المشاريع)
- `GET api/projects` returns `[{id, name, description, objectives[], status, budget:{usdPerDay?, maxModelCallsPerDay?}, sharing, repos[], missions:[{id, title, status, cycle}], documents, spent_today:{usd, calls}}]`.
  - `status` is `active` or `archived`.
  - `sharing` is `isolated`, `share`, `receive` or `both`.
  - `documents` is a count.
- `/api/state` also returns `projects`. `?project=ID` filters its `missions` list.
- `POST api/projects {name, description, objectives, budget, sharing, repos:[{name, repo:'owner/name'}]}` creates a project and returns 201.
- `POST api/projects/:id {...}` updates a project.
- `POST api/projects/:id/archive` and `/resume`. Archive pauses the project's missions; resume restarts them.
- `GET api/projects/:id` returns `{project, missions, documents:[{id, kind, title, url, size, created_at}], connections:[{from_project, to_project, from_claim, to_kind, to_id, score, note}]}`.
- Import: `POST api/projects/:id/documents {kind: repo|doc|paper|file|note, title, url?, content?}`.
  - `content`: pasted text, or a text file read in the browser (txt, md, csv, json).
  - `url`: a GitHub repo as `owner/name` or `https://github.com/...`, or any https page such as an arXiv abstract.
  - PDF upload is not supported yet; the server returns 400 with a message.
  - Delete: `POST api/projects/:id/documents/:doc/delete`.
- `POST api/missions` accepts `project_id`, at the top level or in `mission`. Without it, the mission goes to an automatic project named "عام · General".
- `GET api/search?q=&scope=mission|project|global&project=&mission=` returns `{claims, hypotheses, history, documents:[{id, project_id, kind, title, url, excerpt}]}`. Global search covers the current project plus projects whose sharing is `share` or `both`.

## Global limits
- `POST api/budget {usdPerDay, maxModelCallsPerDay}` sets limits across all projects.
- `/api/state` returns them as `settings.global_budget`.
- Paid models stay off while `usdPerDay` is 0.
- Missions have `policy.confidential` (default true): no external model provider sees the mission.

## New decision names
- `read document`
- `cross-project evidence`
- `cross-project connection`
- `project archived`
- `project resumed`

## New audit names
- `project created`
- `global budget changed`
- `passkey added (bootstrap)`, `passkey added (add)`, `passkey added (recovery)`
- `recovery codes generated`
- `session revoked`
- `all other sessions revoked`
- `passkey revoked`

# Update 3: Hypothesis and Simulation Lab (مختبر الفرضيات والمحاكاة)

A new module. Everything in it is **simulated**: show a persistent "محاكاة · Simulated" badge on every lab result, and never show a lab result with the emerald "verified" colour. Real-world evidence stays elsewhere.

## Reads
- `GET api/lab?project=` returns:
  - `{simulated:true, runs:[{id, title, status: queued|running|done|failed, verdict: supported|rejected|inconclusive|null, model, platform, project_id, mission_id, experiment_id, hypothesis, cost:{compute_ms, simulated_events, model_calls, usd, stopped_by_budget}|null, error, created_at, updated_at}], queued, observations, catalogue}`
  - `catalogue`: `{models:[{id, needs_platform, metrics, method}], platforms:[ids], inputs:{model: "input hints"}, spec_shape}`.
- `GET api/lab/runs/:id` returns the run plus `spec`, `report`, `observations`, and `comparisons:[{arm, metric, predicted, interval:[lo,hi], observed, error, relative_error, within_interval, source}]`. `report` fields:
  - `title`, `hypothesis{text, metric, treatment, control, direction, minEffect, relative}`, `model{id, title{ar,en}}`, `platform`.
  - `verdict` and `baseline_verdict`, `verdict_reason` (English text). When they differ, show both: "at the default values X, but it depends on …".
  - `arms:[{name, replications, metrics:{name:{mean, lo, hi}}, compliance:[{action, rule, text, status, source}]}]`. An arm with compliance issues is **non-compliant**: coral badge, "لا يُستخدم في الواقع · not for real use".
  - `comparison{metric, diff, ci:[lo,hi], p, d, minEffect}`.
  - `robustness:[{param, status, at, verdict, diff}]`, `depends_on:[param]` (reverses the verdict) and `weakened_by:[param]` (makes it uncertain at a range edge). A tornado-style list works well.
  - `evidence:[{source, claim, quote, status}]`: the platform's documented limits and rules.
  - `assumptions:[{name, value, status: verified|documented|calibrated|estimated|unknown, range, source, note}]`. Colour by status. `unknown` is for proprietary behaviour and must look clearly different from `documented`.
  - `unknowns`, `methodology`, `parameters{seed, replications, base, arms, overrides}` ("reproduce": show seed and spec), `uncertainty[]`, `limitations[]`, `recommendations[]`, `validation[]` ("what real evidence would confirm this").
- `GET api/lab/platforms` returns `[{id, name, docs, rate_limits:[{scope, limit, windowSec, status, source, quote}], rules:[{id, text, status, source, quote, forbids}], params, cost_per_request_usd}]`, a read-only "digital twins" page.

## Writes (owner)
- `POST api/lab/runs {spec, project_id?}` queues an experiment. It returns `{id, reused, status}`. An identical spec that already ran is reused instantly (`reused:true, status:'done'`). Validation errors come back as 400 with `error`.
  - Spec shape: `{title, hypothesis:{text, metric, treatment, control, direction, minEffect, relative?}, model, platform?, base:{...}, arms:[{name, inputs:{...}, actions?:[...]}], seed?, replications?:{min,max}}`.
  - A simple form works: pick a model, then a platform if the model needs one, two arms with a few inputs from `catalogue.inputs`, the metric and direction, and the minimum effect.
- `POST api/lab/observations {run_id, arm, metric, value, n?, source, consented:true, note?, observed_at?}` records a real observation. `consented` must be true, and the form should say so: "from your own accounts or people who agreed".

## Timing
Runs execute on the scheduled GitHub runner (every 6 hours) with the prototypes job, so a queued run can take hours. Show "في الانتظار · queued, runs within 6 hours".

## Engine integration (already in api/state)
- The experimenter can now create experiments with `kind:'simulation'` and `environment:'virtual lab (simulation)'`. Their `result` starts with `SIMULATED:`.
- Claims from simulations have `status:'hypothesis'`, never `verified`.
- New decision names: `queued virtual experiment`, `lab spec refused`.
