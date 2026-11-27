-- Invention engine schema (Cloudflare D1 / SQLite). JSON columns are TEXT.
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, problem TEXT NOT NULL,
  constraints TEXT NOT NULL DEFAULT '[]',          -- human-stated constraints
  policy TEXT NOT NULL DEFAULT '{}',               -- forbidden capabilities, budget, gating
  domains TEXT NOT NULL DEFAULT '[]',              -- niche axes for MAP-Elites
  projects TEXT NOT NULL DEFAULT '[]',             -- existing repos to inspect read-only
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
  attempts INTEGER NOT NULL DEFAULT 0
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
