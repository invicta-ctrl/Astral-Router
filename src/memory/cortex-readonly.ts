// Read-only SQLite query against Astral Cortex's local index for fast editor hooks.
// Honors reading_off === true fail-closed (returns blocked: true, count: 0).
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface CortexReadOnlyResult {
  available: boolean;
  blocked: boolean;
  count: number;
  recentTitles?: string[];
}

export function resolveCortexDbPath(): string | null {
  if (process.env.ASTRAL_CORTEX_DB) {
    return existsSync(process.env.ASTRAL_CORTEX_DB) ? process.env.ASTRAL_CORTEX_DB : null;
  }
  const explicitHome = (process.env.ASTRAL_CORTEX_HOME || "").trim();
  if (process.env.ASTRAL_CORTEX_SKIP_INGEST === "1" && !explicitHome) {
    return null;
  }
  const localAppData = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  const defaultDb = join(localAppData, "Astral", "Cortex", "index", "cortex.sqlite");

  // Explicit ASTRAL_CORTEX_HOME is strictly isolated: never fall back to the default live DB.
  if (explicitHome) {
    const key = createHash("sha256").update(resolve(explicitHome).toLowerCase()).digest("hex").slice(0, 16);
    const hashedDb = join(localAppData, "Astral", "Cortex", "index", key, "cortex.sqlite");
    return existsSync(hashedDb) ? hashedDb : null;
  }

  // Resolve configured home from cortex-settings.json (same hash scheme as cortex/src/config.ts)
  let homeDir = "";
  const settingsFile = join(localAppData, "Astral", "cortex-settings.json");
  if (existsSync(settingsFile)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsFile, "utf8")) as { home?: string };
      if (typeof parsed.home === "string" && parsed.home.trim()) homeDir = parsed.home.trim();
    } catch {
      // ignore
    }
  }
  if (homeDir) {
    const key = createHash("sha256").update(resolve(homeDir).toLowerCase()).digest("hex").slice(0, 16);
    const hashedDb = join(localAppData, "Astral", "Cortex", "index", key, "cortex.sqlite");
    if (existsSync(hashedDb)) return hashedDb;
  }
  return existsSync(defaultDb) ? defaultDb : null;
}

export function isCortexReadingOff(dbPath?: string | null): boolean {
  const target = dbPath ?? resolveCortexDbPath();
  if (!target || !existsSync(target)) return false;
  let db: Database | null = null;
  try {
    db = new Database(target, { readonly: true });
    db.exec("PRAGMA busy_timeout = 250;");
    const row = db.query("SELECT value FROM settings WHERE key = 'reading_off'").get() as { value?: string } | null;
    return row?.value === "true";
  } catch {
    return true;
  } finally {
    db?.close();
  }
}

// Words nearly every note has: they match everything, cost the most and say nothing.
const COMMON = new Set(("the and for are was were has had have not but you your our this that these those with from into then than " +
  "what when where which who why how can could should would will just please they them there here its it's").split(" "));
// The count is only a hint for an editor hook: at most this many matches are looked at, never the whole index.
const MAX_SCANNED = 3000;

export function queryCortexReadOnly(
  query: string,
  projectSlug?: string,
  dbPath?: string | null,
): CortexReadOnlyResult {
  const target = dbPath ?? resolveCortexDbPath();
  if (!target || !existsSync(target)) {
    return { available: false, blocked: false, count: 0 };
  }

  let db: Database | null = null;
  try {
    db = new Database(target, { readonly: true });
    db.exec("PRAGMA busy_timeout = 250;");

    const readOff = db
      .query("SELECT value FROM settings WHERE key = 'reading_off'")
      .get() as { value?: string } | null;
    if (readOff?.value === "true") {
      return { available: true, blocked: true, count: 0 };
    }

    // A project without notes needs no text search. The unary + keeps SQLite on the project index.
    if (projectSlug && !db.query("SELECT 1 FROM engrams WHERE project_slug = ? AND +private = 0 AND +redacted = 0 LIMIT 1").get(projectSlug)) {
      return { available: true, blocked: false, count: 0 };
    }

    const tokens = query
      .replace(/["*^():]/g, " ")
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !COMMON.has(t.toLowerCase()))
      .slice(0, 8)
      .map((t) => `"${t}"`)
      .join(" OR ");

    if (!tokens) {
      const row = projectSlug
        ? (db
            .query(
              "SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM engrams WHERE +private = 0 AND +redacted = 0 AND project_slug = ? AND tags_json NOT LIKE '%\"layer:tool\"%' LIMIT 21)",
            )
            .get(projectSlug) as { cnt?: number } | null)
        : (db
            .query(
              "SELECT COUNT(*) AS cnt FROM (SELECT 1 FROM engrams WHERE private = 0 AND redacted = 0 AND shelf = 'kept' LIMIT 21)",
            )
            .get() as { cnt?: number } | null);
      return { available: true, blocked: false, count: Number(row?.cnt ?? 0) };
    }

    db.exec("PRAGMA mmap_size = 1073741824;"); // mapped pages: a hook starts with a cold page cache
    const sql = projectSlug
      ? `SELECT COUNT(*) AS cnt FROM (
           SELECT 1 FROM (SELECT engram_id FROM engrams_fts WHERE engrams_fts MATCH ? LIMIT ${MAX_SCANNED}) f
           JOIN engrams e ON e.engram_id = f.engram_id
           WHERE e.private = 0 AND e.redacted = 0 AND e.project_slug = ? AND e.tags_json NOT LIKE '%"layer:tool"%'
           LIMIT 21
         )`
      : `SELECT COUNT(*) AS cnt FROM (
           SELECT 1 FROM (SELECT engram_id FROM engrams_fts WHERE engrams_fts MATCH ? LIMIT ${MAX_SCANNED}) f
           JOIN engrams e ON e.engram_id = f.engram_id
           WHERE e.private = 0 AND e.redacted = 0 AND e.tags_json NOT LIKE '%"layer:tool"%'
           LIMIT 21
         )`;

    const row = (projectSlug ? db.query(sql).get(tokens, projectSlug) : db.query(sql).get(tokens)) as { cnt?: number } | null;
    return { available: true, blocked: false, count: Number(row?.cnt ?? 0) };
  } catch {
    return { available: false, blocked: false, count: 0 };
  } finally {
    db?.close();
  }
}

export function cortexSessionContextReadOnly(projectSlug?: string, dbPath?: string | null): { available: boolean; blocked: boolean; summary: string } {
  const target = dbPath ?? resolveCortexDbPath();
  if (!target || !existsSync(target)) {
    return { available: false, blocked: false, summary: "" };
  }

  let db: Database | null = null;
  try {
    db = new Database(target, { readonly: true });
    db.exec("PRAGMA busy_timeout = 250;");

    const readOff = db
      .query("SELECT value FROM settings WHERE key = 'reading_off'")
      .get() as { value?: string } | null;
    if (readOff?.value === "true") {
      return { available: true, blocked: true, summary: "" };
    }

    const rows = (projectSlug
      ? db
          .query(
            `SELECT title, shelf FROM engrams
             WHERE private = 0 AND redacted = 0 AND project_slug = ? AND tags_json NOT LIKE '%"layer:tool"%'
             ORDER BY CASE WHEN shelf = 'kept' THEN 0 ELSE 1 END, created_at DESC LIMIT 5`,
          )
          .all(projectSlug)
      : db
          .query(
            `SELECT title, shelf FROM engrams
             WHERE private = 0 AND redacted = 0 AND shelf = 'kept'
             ORDER BY created_at DESC LIMIT 5`,
          )
          .all()) as Array<{ title: string; shelf: string }>;

    if (!rows.length) return { available: true, blocked: false, summary: "" };
    const summary = `Astral Cortex (${projectSlug ?? "global"}): ${rows.map((r) => `[${r.shelf}] ${r.title}`).join("; ")}`;
    return { available: true, blocked: false, summary };
  } catch {
    return { available: true, blocked: true, summary: "" };
  } finally {
    db?.close();
  }
}
