// Read-only SQLite query against Astral Cortex's local index for fast editor hooks.
// Honors reading_off === true fail-closed (returns blocked: true, count: 0).
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const CONVENTION_MASK_BYTES = 65_536;
const BRAIN_BIN_MAGIC = 0x4e494241;

function conventionDomainBit(domain: string): number {
  const key = domain.trim().toLowerCase().replace(/^convention:/, "");
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h = Math.imul(h ^ key.charCodeAt(i), 16777619) >>> 0;
  }
  return h & (CONVENTION_MASK_BYTES * 8 - 1);
}

let cachedMask: { path: string; mtimeMs: number; mask: Uint8Array } | null = null;

/**
 * Reads ONLY the 64B header + <= 64 KB `convention:*` domain bitmask slice out of `brain.bin`,
 * cached by file `mtimeMs` for < 0.05 ms lookups (never reads the full 4.64 MB file).
 */
export function hasConventionInBitmask(domain: string, dbPath?: string | null): boolean {
  const target = dbPath ?? resolveCortexDbPath();
  if (!target) return false;
  const binPath = join(dirname(target), "brain.bin");
  if (!existsSync(binPath)) return false;
  try {
    const mtimeMs = statSync(binPath).mtimeMs;
    if (!cachedMask || cachedMask.path !== binPath || cachedMask.mtimeMs !== mtimeMs) {
      const fd = openSync(binPath, "r");
      try {
        const headerBuf = Buffer.allocUnsafe(64);
        if (readSync(fd, headerBuf, 0, 64, 0) < 64) return false;
        const view = new DataView(headerBuf.buffer, headerBuf.byteOffset, 64);
        if (view.getUint32(0, true) !== BRAIN_BIN_MAGIC) return false;
        const offMask = view.getUint32(32, true);
        const maskLen = Math.min(CONVENTION_MASK_BYTES, view.getUint32(36, true));
        if (maskLen === 0) return false;
        const mask = new Uint8Array(maskLen);
        const bytesRead = readSync(fd, mask, 0, maskLen, offMask);
        if (bytesRead < maskLen) return false;
        cachedMask = { path: binPath, mtimeMs, mask };
      } finally {
        closeSync(fd);
      }
    }
    const bit = conventionDomainBit(domain);
    return ((cachedMask.mask[bit >>> 3] ?? 0) & (1 << (bit & 7))) !== 0;
  } catch {
    return false;
  }
}

export interface SeparatedContextBlocks {
  available: boolean;
  blocked: boolean;
  userTruth: string[];
  projectEvidence: string[];
  agentMemory: string[];
  formatted: string;
}

/**
 * Returns strictly separated context blocks for every routed task:
 *   [USER_TRUTH / CONVENTIONS]  — owner `convention:*` nodes (fast < 64 KB bitmask gated)
 *   [PROJECT_EVIDENCE]          — self-authored kept records for this project
 *   [AGENT_MEMORY]              — AI-authored playbooks/sessions (strictly separate layer)
 * Honors `reading_off === true` fail-closed.
 */
export function cortexSeparatedContext(
  projectSlug?: string,
  domainHint?: string,
  dbPath?: string | null,
): SeparatedContextBlocks {
  const empty: SeparatedContextBlocks = {
    available: false,
    blocked: false,
    userTruth: [],
    projectEvidence: [],
    agentMemory: [],
    formatted: "",
  };
  const target = dbPath ?? resolveCortexDbPath();
  if (!target || !existsSync(target)) return empty;

  let db: Database | null = null;
  try {
    db = new Database(target, { readonly: true });
    db.exec("PRAGMA busy_timeout = 250;");
    const readOff = db.query("SELECT value FROM settings WHERE key = 'reading_off'").get() as { value?: string } | null;
    if (readOff?.value === "true") {
      return { ...empty, available: true, blocked: true };
    }

    const userTruth: string[] = [];
    const wantConventions = !domainHint || hasConventionInBitmask(domainHint, target) || !cachedMask;
    if (wantConventions) {
      const convRows = db
        .query(
          `SELECT title FROM engrams
           WHERE private = 0 AND redacted = 0 AND author_role = 'self' AND tags_json LIKE '%"convention:%'
           ORDER BY created_at DESC LIMIT 8`,
        )
        .all() as Array<{ title: string }>;
      for (const r of convRows) userTruth.push(r.title);
    }

    const evidenceRows = (projectSlug
      ? db
          .query(
            `SELECT title FROM engrams
             WHERE private = 0 AND redacted = 0 AND author_role = 'self' AND project_slug = ?
               AND tags_json NOT LIKE '%"layer:tool"%' AND tags_json NOT LIKE '%"layer:ai-ops"%'
             ORDER BY CASE WHEN shelf = 'kept' THEN 0 ELSE 1 END, created_at DESC LIMIT 6`,
          )
          .all(projectSlug)
      : db
          .query(
            `SELECT title FROM engrams
             WHERE private = 0 AND redacted = 0 AND author_role = 'self' AND shelf = 'kept'
               AND tags_json NOT LIKE '%"layer:tool"%' AND tags_json NOT LIKE '%"layer:ai-ops"%'
             ORDER BY created_at DESC LIMIT 6`,
          )
          .all()) as Array<{ title: string }>;
    const projectEvidence = evidenceRows.map((r) => r.title);

    const agentRows = (projectSlug
      ? db
          .query(
            `SELECT title FROM engrams
             WHERE private = 0 AND redacted = 0 AND author_role = 'ai' AND project_slug = ?
               AND tags_json NOT LIKE '%"layer:tool"%' AND tags_json NOT LIKE '%"layer:ai-ops"%'
             ORDER BY created_at DESC LIMIT 4`,
          )
          .all(projectSlug)
      : db
          .query(
            `SELECT title FROM engrams
             WHERE private = 0 AND redacted = 0 AND author_role = 'ai' AND shelf = 'kept'
               AND tags_json NOT LIKE '%"layer:tool"%' AND tags_json NOT LIKE '%"layer:ai-ops"%'
             ORDER BY created_at DESC LIMIT 4`,
          )
          .all()) as Array<{ title: string }>;
    const agentMemory = agentRows.map((r) => r.title);

    const sections: string[] = [];
    if (userTruth.length) sections.push(`[USER_TRUTH / CONVENTIONS]\n${userTruth.map((t) => `- ${t}`).join("\n")}`);
    if (projectEvidence.length) sections.push(`[PROJECT_EVIDENCE]\n${projectEvidence.map((t) => `- ${t}`).join("\n")}`);
    if (agentMemory.length) sections.push(`[AGENT_MEMORY]\n${agentMemory.map((t) => `- ${t}`).join("\n")}`);

    return {
      available: true,
      blocked: false,
      userTruth,
      projectEvidence,
      agentMemory,
      formatted: sections.join("\n\n"),
    };
  } catch {
    return { ...empty, available: true, blocked: true };
  } finally {
    db?.close();
  }
}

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
