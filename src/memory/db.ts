// The one SQLite file behind project memory and routing's usage log. Several server and hook processes use it at once.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export function dataDir() {
  const dir = resolve(process.env.ASTRAL_DATA || join(import.meta.dir, "..", "..", "data"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

// One entry per schema version: append here, never edit a released entry.
export const MIGRATIONS = [`
  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_slug TEXT NOT NULL DEFAULT '',
    scope TEXT NOT NULL CHECK (scope IN ('global', 'project')),
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX memories_key ON memories (scope, project_slug, kind, title);
  CREATE VIRTUAL TABLE memories_fts USING fts5 (title, content, tags, content='memories', content_rowid='id');
  CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts (rowid, title, content, tags) VALUES (new.id, new.title, new.content, new.tags);
  END;
  CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts (memories_fts, rowid, title, content, tags) VALUES ('delete', old.id, old.title, old.content, old.tags);
  END;
  CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts (memories_fts, rowid, title, content, tags) VALUES ('delete', old.id, old.title, old.content, old.tags);
    INSERT INTO memories_fts (rowid, title, content, tags) VALUES (new.id, new.title, new.content, new.tags);
  END;
  -- slug ownership lives here, so losing projects.json never hands one project's memories to another
  CREATE TABLE slugs (path TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE);
`, `
  -- routing's usage log (src/learn.ts). words: stemmed catalog words only, never the text of a task.
  -- skills: the slugs offered (one per line), or the one that was read.
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('route', 'gap', 'read')),
    project TEXT NOT NULL,
    stack TEXT NOT NULL,
    words TEXT NOT NULL,
    skills TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX events_at ON events (at);
`, `
  -- outcome-weighted feedback for routing (src/learn.ts).
  CREATE TABLE outcomes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL,
    stack TEXT NOT NULL,
    slug TEXT NOT NULL,
    ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
    via TEXT NOT NULL DEFAULT 'tool',
    at INTEGER NOT NULL
  );
  CREATE INDEX outcomes_at ON outcomes (at);
`];

export const JOB_BANDIT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS job_bandit (
    job_type TEXT NOT NULL,
    model_id TEXT NOT NULL,
    language_bucket TEXT NOT NULL,
    domain TEXT NOT NULL,
    pulls INTEGER NOT NULL DEFAULT 0,
    successes REAL NOT NULL DEFAULT 0,
    failures REAL NOT NULL DEFAULT 0,
    latency_ema_ms REAL NOT NULL DEFAULT 0,
    last_updated_ms INTEGER NOT NULL,
    PRIMARY KEY (job_type, model_id, language_bucket, domain)
  );
`;

const open = new Map<string, Database>();

/** How long to wait for another process. Hooks lower it before the database is opened, so a prompt never waits. */
export let busyMs = 5000;
export function setBusyMs(ms: number) {
  busyMs = ms;
}

/** wait: how long this connection waits for another process. Each wait has its own connection. */
export function db(wait = busyMs) {
  const file = join(dataDir(), "memory.db");
  const key = `${wait} ${file}`;
  const cached = open.get(key);
  if (cached) return cached;
  const d = new Database(file);
  try {
    prepare(d, wait);
  } catch (error) {
    d.close();
    throw error;
  }
  open.set(key, d);
  return d;
}

function prepare(d: Database, wait: number) {
  d.run(`PRAGMA busy_timeout = ${wait}`);
  const version = () => (d.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version() > MIGRATIONS.length) {
    throw new Error("memory.db was written by a newer version of Astral Router; update this copy.");
  }
  // Switching a new file to WAL can report "busy" without waiting, when processes start together.
  const currentMode = (d.query("PRAGMA journal_mode").get() as { journal_mode: string } | null)?.journal_mode;
  if (currentMode?.toLowerCase() !== "wal") {
    for (const deadline = Date.now() + wait; ;) {
      try {
        d.run("PRAGMA journal_mode = WAL");
        break;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
        Bun.sleepSync(20);
      }
    }
  }
  if (version() < MIGRATIONS.length) {
    d.transaction(() => {
      for (let v = version(); v < MIGRATIONS.length; v++) d.run(MIGRATIONS[v]!);
      d.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
    }).immediate();
  }
  // Added outside MIGRATIONS so user_version stays 3 for older hooks and v3 tests.
  if (!d.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_bandit'").get()) {
    d.run(JOB_BANDIT_SCHEMA);
  }
}

export function closeDb() {
  for (const d of open.values()) d.close();
  open.clear();
}
