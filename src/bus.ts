// Lightweight Inter-Agent Bus backed by local SQLite (ai-sessions/bus/bus.sqlite, outside Git).
// WAL + busy_timeout=5000 + secret scrubbing on write; zero polling required.
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..", "..");
const SECRET_RE: RegExp[] = [
  /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bsk_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{25,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._-]{24,}\b/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\b(?:token|password|secret|api[_-]?key)\s*[:=]\s*[^\s|;,]{8,}/gi,
];

export function scrubBusSecrets(input: string): string {
  let out = input;
  for (const re of SECRET_RE) out = out.replace(re, "[REDACTED]");
  return out;
}

export function scrubBusValue(val: unknown): unknown {
  if (typeof val === "string") return scrubBusSecrets(val);
  if (Array.isArray(val)) return val.map(scrubBusValue);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = scrubBusValue(v);
    }
    return out;
  }
  return val;
}

export function defaultBusDbPath(): string {
  const aiSessions = process.env.ASTRAL_AI_SESSIONS_DIR
    ? resolve(process.env.ASTRAL_AI_SESSIONS_DIR)
    : resolve(REPO, "..", "ai-sessions");
  return join(aiSessions, "bus", "bus.sqlite");
}

function openBusDb(dbPath = defaultBusDbPath(), readonly = false): Database {
  if (!readonly) mkdirSync(dirname(dbPath), { recursive: true });
  const d = new Database(dbPath, readonly ? { readonly: true } : { create: true });
  d.run("PRAGMA busy_timeout = 5000;");
  if (!readonly) {
    d.run("PRAGMA journal_mode = WAL;");
    d.run("PRAGMA synchronous = NORMAL;");
    d.run(`
      CREATE TABLE IF NOT EXISTS bus_messages (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL,
        recipient TEXT NOT NULL,
        project_slug TEXT,
        intent TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        reply_from TEXT,
        reply_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        expires_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_bus_recipient_status ON bus_messages(recipient, status, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_bus_project_status ON bus_messages(project_slug, status, created_at DESC);
    `);
  }
  return d;
}

export interface AgentPostInput {
  from: string;
  to: string;
  project_slug?: string;
  intent: string;
  payload: unknown;
  ttl_hours?: number;
}

export interface BusMessage {
  id: string;
  sender: string;
  recipient: string;
  project_slug: string | null;
  intent: string;
  payload: unknown;
  status: string;
  reply_from: string | null;
  reply: unknown;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
}

export function agentPost(input: AgentPostInput, dbPath = defaultBusDbPath()): { ok: true; message_id: string; expires_at: string } {
  const d = openBusDb(dbPath);
  try {
    const id = `msg_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const now = new Date();
    const nowIso = now.toISOString();
    const ttlHours = typeof input.ttl_hours === "number" && input.ttl_hours > 0 ? Math.min(720, input.ttl_hours) : 72;
    const expiresAt = new Date(now.getTime() + ttlHours * 3600_000).toISOString();
    const cleanPayload = scrubBusValue(input.payload);
    const payloadJson = JSON.stringify(cleanPayload ?? {});
    const slug = input.project_slug?.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 64) || null;

    d.query(`
      INSERT INTO bus_messages (id, sender, recipient, project_slug, intent, payload_json, status, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)
    `).run(
      id,
      scrubBusSecrets(input.from.trim()).slice(0, 64),
      scrubBusSecrets(input.to.trim()).slice(0, 64),
      slug,
      scrubBusSecrets(input.intent.trim()).slice(0, 120),
      payloadJson.slice(0, 8192),
      nowIso,
      nowIso,
      expiresAt,
    );
    return { ok: true, message_id: id, expires_at: expiresAt };
  } finally {
    d.close();
  }
}

export function agentInbox(
  input: { agent_id: string; project_slug?: string; status?: "open" | "closed" | "all"; limit?: number },
  dbPath = defaultBusDbPath(),
): { count: number; truncated: boolean; messages: Array<Record<string, unknown>> } {
  if (!existsSync(dbPath)) return { count: 0, truncated: false, messages: [] };
  const d = openBusDb(dbPath);
  try {
    const nowIso = new Date().toISOString();
    const status = input.status ?? "open";
    const limit = Math.min(30, Math.max(1, input.limit ?? 15));
    const clauses: string[] = ["(expires_at IS NULL OR expires_at > ?)"];
    const params: Array<string | number> = [nowIso];

    if (input.agent_id && input.agent_id !== "*" && input.agent_id !== "any") {
      clauses.push("(recipient = ? OR recipient = 'any' OR recipient = '*')");
      params.push(input.agent_id.trim());
    }
    if (status !== "all") {
      clauses.push("status = ?");
      params.push(status);
    }
    if (input.project_slug) {
      clauses.push("project_slug = ?");
      params.push(input.project_slug.trim().toLowerCase());
    }
    params.push(limit);

    const rows = d.query(`
      SELECT id, sender, recipient, project_slug, intent, payload_json, status, reply_from, reply_json, created_at, updated_at, expires_at
      FROM bus_messages
      WHERE ${clauses.join(" AND ")}
      ORDER BY created_at DESC
      LIMIT ?
    `).all(...params) as Array<Record<string, unknown>>;

    // Enforce <= 2 KB compact response budget
    const MAX_BYTES = 2048;
    const out: Array<Record<string, unknown>> = [];
    let bytes = 48;
    let truncated = false;
    for (const r of rows) {
      let payloadPreview: unknown;
      try {
        const raw = String(r.payload_json ?? "{}");
        payloadPreview = raw.length > 260 ? raw.slice(0, 260) + "..." : JSON.parse(raw);
      } catch {
        payloadPreview = String(r.payload_json ?? "").slice(0, 260);
      }
      const item: Record<string, unknown> = {
        id: r.id,
        from: r.sender,
        to: r.recipient,
        ...(r.project_slug ? { project_slug: r.project_slug } : {}),
        intent: r.intent,
        status: r.status,
        created_at: r.created_at,
        payload: payloadPreview,
        ...(r.reply_from ? { reply_from: r.reply_from } : {}),
      };
      const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 2;
      if (out.length > 0 && bytes + itemBytes > MAX_BYTES) {
        truncated = true;
        break;
      }
      bytes += itemBytes;
      out.push(item);
    }
    return { count: out.length, truncated, messages: out };
  } finally {
    d.close();
  }
}

export function agentReply(
  input: { message_id: string; from: string; status?: "closed" | "replied" | "open"; result: unknown },
  dbPath = defaultBusDbPath(),
): { ok: boolean; message_id: string; status: string; project_slug: string | null; intent: string | null; error?: string } {
  if (!existsSync(dbPath)) {
    return { ok: false, message_id: input.message_id, status: "missing", project_slug: null, intent: null, error: "Bus database not initialized." };
  }
  const d = openBusDb(dbPath);
  try {
    const existing = d
      .query("SELECT id, project_slug, intent FROM bus_messages WHERE id = ?")
      .get(input.message_id) as { id: string; project_slug: string | null; intent: string } | null;
    if (!existing) {
      return { ok: false, message_id: input.message_id, status: "not_found", project_slug: null, intent: null, error: `Message "${input.message_id}" not found.` };
    }
    const nextStatus = input.status ?? "closed";
    const nowIso = new Date().toISOString();
    const replyJson = JSON.stringify(scrubBusValue(input.result ?? {})).slice(0, 8192);
    d.query(`
      UPDATE bus_messages
      SET status = ?, reply_from = ?, reply_json = ?, updated_at = ?
      WHERE id = ?
    `).run(nextStatus, scrubBusSecrets(input.from.trim()).slice(0, 64), replyJson, nowIso, input.message_id);
    return { ok: true, message_id: input.message_id, status: nextStatus, project_slug: existing.project_slug, intent: existing.intent };
  } finally {
    d.close();
  }
}

/** Fast read-only count of open non-expired bus messages (<= 1ms, fail-safe). */
export function countBusUnread(projectSlug?: string, dbPath = defaultBusDbPath()): number {
  if (!existsSync(dbPath)) return 0;
  let d: Database | undefined;
  try {
    d = openBusDb(dbPath, true);
    const nowIso = new Date().toISOString();
    const row = projectSlug
      ? (d.query("SELECT COUNT(*) AS n FROM bus_messages WHERE status = 'open' AND (expires_at IS NULL OR expires_at > ?) AND (project_slug = ? OR project_slug IS NULL)").get(nowIso, projectSlug) as { n?: number } | null)
      : (d.query("SELECT COUNT(*) AS n FROM bus_messages WHERE status = 'open' AND (expires_at IS NULL OR expires_at > ?)").get(nowIso) as { n?: number } | null);
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  } finally {
    try { d?.close(); } catch { /* ignore */ }
  }
}
