-- Invention engine schema (Cloudflare D1 / SQLite). JSON columns are TEXT.
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, problem TEXT NOT NULL,
  constraints TEXT NOT NULL DEFAULT '[]',          -- human-stated constraints
  policy TEXT NOT NULL DEFAULT '{}',               -- forbidden capabilities, budget, gating
  domains TEXT NOT NULL DEFAULT '[]',              -- niche axes for MAP-Elites
  projects TEXT NOT NULL DEFAULT '[]',             -- repos linked to this mission (read-only)
  project_id TEXT,                                 -- the workspace project this mission belongs to
  status TEXT NOT NULL DEFAULT 'active', cycle INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY, mission_id TEXT, url TEXT NOT NULL, title TEXT, kind TEXT NOT NULL,
  content_hash TEXT, excerpt TEXT, retrieved_at TEXT NOT NULL, quality REAL
);
-- Every statement the engine relies on. status: verified|assumption|hypothesis|speculation|refuted
CREATE TABLE IF NOT EXISTS claims (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
  capability TEXT, effect TEXT,                    -- effect: enables|forbids|limits
  quote TEXT, source_ids TEXT NOT NULL DEFAULT '[]', verify_url TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gaps (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, question TEXT NOT NULL, capability TEXT,
  status TEXT NOT NULL DEFAULT 'open', created_cycle INTEGER NOT NULL, resolved_cycle INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL DEFAULT 'analysis'
);
CREATE TABLE IF NOT EXISTS hypotheses (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, parent_ids TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL, mechanism TEXT NOT NULL, origin TEXT NOT NULL,       -- agent + operator
  cross_domain TEXT, required_capabilities TEXT NOT NULL DEFAULT '[]',
  implementation TEXT NOT NULL DEFAULT '[]', validation TEXT NOT NULL DEFAULT '{}',
  niche TEXT NOT NULL, signature TEXT NOT NULL,
  status TEXT NOT NULL, status_reason TEXT, proof TEXT NOT NULL DEFAULT '[]',
  scores TEXT NOT NULL DEFAULT '{}', generation INTEGER NOT NULL DEFAULT 0,
  visits INTEGER NOT NULL DEFAULT 0, value_sum REAL NOT NULL DEFAULT 0,
  created_cycle INTEGER NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS critiques (
  id TEXT PRIMARY KEY, hypothesis_id TEXT NOT NULL, agent TEXT NOT NULL, round INTEGER NOT NULL,
  argument TEXT NOT NULL, severity TEXT NOT NULL, claim_ids TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY, hypothesis_id TEXT NOT NULL, mission_id TEXT NOT NULL, kind TEXT NOT NULL,
  plan TEXT NOT NULL, metric TEXT NOT NULL, success_threshold TEXT NOT NULL,
  environment TEXT NOT NULL, status TEXT NOT NULL, approval_id TEXT,
  result TEXT, metric_value REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL,
  summary TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', decided_at TEXT, note TEXT
);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, mission_id TEXT, cycle INTEGER, agent TEXT NOT NULL, action TEXT NOT NULL,
  rationale TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS costs (
  id TEXT PRIMARY KEY, mission_id TEXT, cycle INTEGER, role TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
  tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, usd REAL NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, hypothesis_id TEXT, kind TEXT NOT NULL,
  name TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS history (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, cycle INTEGER NOT NULL, summary TEXT NOT NULL,
  next_questions TEXT NOT NULL DEFAULT '[]', progress TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
-- Versioned library of research strategies (algorithm parameters). One is active; candidates are
-- benchmarked against it by the internal research loop and need approval to become active.
CREATE TABLE IF NOT EXISTS strategies (
  id TEXT PRIMARY KEY, version INTEGER NOT NULL, name TEXT NOT NULL, params TEXT NOT NULL, status TEXT NOT NULL,
  parent_id TEXT, rationale TEXT, benchmarks TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, activated_at TEXT
);
-- Owner bookmarks on discoveries (claims, hypotheses, experiments).
CREATE TABLE IF NOT EXISTS bookmarks (id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL);
-- Self-improvement: proposed changes to the engine's own prompts, trialled then adopted or reverted.
CREATE TABLE IF NOT EXISTS method_changes (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL, rationale TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', baseline TEXT, trial_from_cycle INTEGER, outcome TEXT, created_at TEXT NOT NULL
);
-- Global switches (emergency stop) and schema version.
CREATE TABLE IF NOT EXISTS system (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
INSERT OR IGNORE INTO system (key, value, updated_at) VALUES ('schema_version', '1', '1970-01-01'), ('emergency_stop', 'off', '1970-01-01');
-- Event queue: the scheduler only spends model calls when events are pending.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, mission_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, error TEXT,
  run_after TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_pending ON events(status, run_after);
CREATE INDEX IF NOT EXISTS idx_hyp_mission ON hypotheses(mission_id, status);
CREATE INDEX IF NOT EXISTS idx_claims_cap ON claims(mission_id, capability);
-- Free D1 plan: 5 million rows read a day, and a scan without an index reads the whole table. Every model call checks
-- the day's usage in costs (per provider, mission, project, all), so these lookups must use indexes (2026-11-30: the
-- engine stopped answering for about three hours until the daily reset).
CREATE INDEX IF NOT EXISTS idx_costs_provider_day ON costs(provider, created_at);
CREATE INDEX IF NOT EXISTS idx_costs_mission_day ON costs(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_costs_day ON costs(created_at);
CREATE INDEX IF NOT EXISTS idx_decisions_mission ON decisions(mission_id, created_at);
CREATE INDEX IF NOT EXISTS idx_experiments_mission ON experiments(mission_id, status);
CREATE INDEX IF NOT EXISTS idx_experiments_kind ON experiments(kind, status);
CREATE INDEX IF NOT EXISTS idx_sources_mission ON sources(mission_id);
CREATE INDEX IF NOT EXISTS idx_gaps_mission ON gaps(mission_id, status);
CREATE INDEX IF NOT EXISTS idx_events_mission ON events(mission_id, status);
CREATE INDEX IF NOT EXISTS idx_events_mission_due ON events(mission_id, run_after);
-- 2026-12-01: still 3 million rows read by 09:00 UTC. The progress check's "seed source" subquery scanned every source
-- for every verified claim, and each fetched source was de-duplicated by scanning all sources.
CREATE INDEX IF NOT EXISTS idx_sources_kind ON sources(kind);
CREATE INDEX IF NOT EXISTS idx_sources_url ON sources(url);
CREATE INDEX IF NOT EXISTS idx_decisions_cycle ON decisions(mission_id, cycle);
CREATE INDEX IF NOT EXISTS idx_history_mission ON history(mission_id, cycle);
CREATE INDEX IF NOT EXISTS idx_critiques_hyp ON critiques(hypothesis_id);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
CREATE INDEX IF NOT EXISTS idx_artifacts_mission ON artifacts(mission_id, kind);
CREATE INDEX IF NOT EXISTS idx_method_changes_mission ON method_changes(mission_id, status);
-- Evolution engine. One table for radar findings, roadmap proposals and model evaluations; one for releases
-- (versioned snapshots of the runtime configuration, used for rollback). Every change is also an audit row.
CREATE TABLE IF NOT EXISTS evolution_items (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL,          -- radar | proposal | eval
  key TEXT NOT NULL,                                -- dedup key (url, model id, proposal signature)
  title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}',
  change_kind TEXT, risk TEXT, status TEXT NOT NULL, -- radar: new|seen; proposal: open|testing|adopted|rejected|awaiting_approval|rolled_back|dropped
  score REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_evo_key ON evolution_items(kind, key);
CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY, version INTEGER NOT NULL, reason TEXT NOT NULL, config TEXT NOT NULL,
  evidence TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active', created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT, detail TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_day ON audit(created_at);
-- Owner-only security. Passkeys (WebAuthn) are the sign-in; sessions are server-side and revocable; every
-- sign-in attempt is logged. Only hashes of session tokens and recovery codes are stored.
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]', name TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, passkey_id TEXT, device TEXT, ip TEXT, country TEXT,
  created_at TEXT NOT NULL, last_seen TEXT NOT NULL, expires_at TEXT NOT NULL, revoked_at TEXT
);
CREATE TABLE IF NOT EXISTS login_events (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, method TEXT, ip TEXT, country TEXT, device TEXT, detail TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_events ON login_events(created_at);
CREATE TABLE IF NOT EXISTS recovery_codes (id TEXT PRIMARY KEY, code_hash TEXT NOT NULL, created_at TEXT NOT NULL, used_at TEXT);
-- Projects: independent workspaces, each with its own objectives, budget, documents, missions and memory.
-- sharing: isolated (default) | share (others may learn from it) | receive (may learn from others) | both
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', objectives TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active', budget TEXT NOT NULL DEFAULT '{}', sharing TEXT NOT NULL DEFAULT 'isolated',
  repos TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- Imported knowledge per project: repositories, technical documents, papers, files, notes.
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, url TEXT,
  content TEXT NOT NULL, content_hash TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_project ON documents(project_id);
-- Cross-project intelligence: evidence in one project that bears on a question or idea in another.
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY, from_project TEXT NOT NULL, to_project TEXT NOT NULL, from_claim TEXT NOT NULL,
  to_kind TEXT NOT NULL, to_id TEXT NOT NULL, score REAL NOT NULL, note TEXT, created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_connections ON connections(from_claim, to_id);
-- Hypothesis and simulation lab: virtual experiments (never real-world evidence) and real observations for calibration.
CREATE TABLE IF NOT EXISTS lab_runs (
  id TEXT PRIMARY KEY, project_id TEXT, mission_id TEXT, experiment_id TEXT, title TEXT NOT NULL,
  spec TEXT NOT NULL, spec_hash TEXT NOT NULL, status TEXT NOT NULL, verdict TEXT, report TEXT, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lab_runs_status ON lab_runs(status);
CREATE INDEX IF NOT EXISTS idx_lab_runs_hash ON lab_runs(spec_hash);
CREATE TABLE IF NOT EXISTS lab_observations (
  id TEXT PRIMARY KEY, project_id TEXT, run_id TEXT, arm TEXT, metric TEXT NOT NULL, value REAL NOT NULL, n INTEGER,
  source TEXT NOT NULL, consented INTEGER NOT NULL, note TEXT, observed_at TEXT, created_at TEXT NOT NULL
);

-- Compute lab: every real execution of experiment code (one row per run), with its evidence.
CREATE TABLE IF NOT EXISTS compute_runs (
  id TEXT PRIMARY KEY, experiment_id TEXT NOT NULL, mission_id TEXT NOT NULL, iteration INTEGER NOT NULL,
  split TEXT NOT NULL, status TEXT NOT NULL,              -- ok | error | timeout
  code_sha256 TEXT NOT NULL, metrics TEXT, baselines TEXT, error_tail TEXT, log_tail TEXT, seconds REAL,
  env TEXT, data_sha256 TEXT, run_url TEXT, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS compute_runs_exp ON compute_runs(experiment_id, iteration);

-- Evolution Kernel: every incident the watchdog sees, what it did, and when it gave up and escalated.
CREATE TABLE IF NOT EXISTS kernel_incidents (
  id TEXT PRIMARY KEY, signature TEXT NOT NULL UNIQUE, source TEXT NOT NULL, category TEXT NOT NULL,
  status TEXT NOT NULL,                       -- open | repairing | resolved | escalated
  attempts INTEGER NOT NULL DEFAULT 0, last_action TEXT, detail TEXT NOT NULL DEFAULT '{}',
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, resolved_at TEXT
);
