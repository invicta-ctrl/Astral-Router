// The one SQLite file behind project memory. Several server and hook processes use it at once.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

export function dataDir() {
  const dir = resolve(process.env.ASTRAL_DATA || join(import.meta.dir, "..", "..", "data"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

// One entry per schema version: append here, never edit a released entry.
const MIGRATIONS = [`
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
`];

const open = new Map<string, Database>();

/** How long to wait for another process. Hooks lower it before the database is opened, so a prompt never waits. */
export let busyMs = 5000;
export function setBusyMs(ms: number) {
  busyMs = ms;
}

export function db() {
  const file = join(dataDir(), "memory.db");
  const cached = open.get(file);
  if (cached) return cached;
  const d = new Database(file);
  d.run(`PRAGMA busy_timeout = ${busyMs}`);
  const version = () => (d.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version() > MIGRATIONS.length) {
    d.close();
    throw new Error("memory.db was written by a newer version of Astral Router; update this copy.");
  }
  // Switching a new file to WAL can report "busy" without waiting, when processes start together.
  for (const deadline = Date.now() + busyMs; ;) {
    try {
      d.run("PRAGMA journal_mode = WAL");
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      Bun.sleepSync(20);
    }
  }
  if (version() < MIGRATIONS.length) {
    d.transaction(() => {
      for (let v = version(); v < MIGRATIONS.length; v++) d.run(MIGRATIONS[v]!);
      d.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
    }).immediate();
  }
  open.set(file, d);
  return d;
}

export function closeDb() {
  for (const d of open.values()) d.close();
  open.clear();
}
