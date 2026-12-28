-- Astral Router Cloud D1 Schema (Always-On Skill Catalog + Bidirectional Learning Sync)
CREATE TABLE IF NOT EXISTS skills (
  slug TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  description TEXT NOT NULL,
  lines INTEGER NOT NULL DEFAULT 0,
  preferred INTEGER NOT NULL DEFAULT 0,
  explicit INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS skills_fts USING fts5(
  slug UNINDEXED,
  source,
  description
);

CREATE TABLE IF NOT EXISTS aas_skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS aas_fts USING fts5(
  id UNINDEXED,
  name,
  description,
  category
);

CREATE TABLE IF NOT EXISTS refs (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS learning_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  client TEXT NOT NULL DEFAULT 'remote',
  project TEXT NOT NULL DEFAULT '',
  words TEXT NOT NULL DEFAULT '',
  skills TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  pulled INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_learning_pulled ON learning_events(pulled, id);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
