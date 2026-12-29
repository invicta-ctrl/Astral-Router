// Read-only handoff continuity loader for editor session-start hooks.
// Zero writes, fail-closed when Cortex reading_off === true, returns null on missing or malformed files.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { isCortexReadingOff } from "./cortex-readonly";

const MAX_SUMMARY = 300;
const SAFE_SLUG = /^[A-Za-z0-9._-]+$/;

const oneLine = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

function parseExpiry(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string" && v.trim()) return Date.parse(v.trim());
  return NaN;
}

export interface HandoffReadOptions {
  sessionsDir?: string;
  dbPath?: string | null;
  nowMs?: number;
}

export function resolveHandoffPath(slug: string, sessionsDir?: string): string | null {
  if (!slug || !SAFE_SLUG.test(slug) || slug === "." || slug === "..") return null;
  const root = sessionsDir ?? process.env.ASTRAL_AI_SESSIONS_DIR ?? join(resolve(import.meta.dir, "..", "..", ".."), "ai-sessions");
  const dir = resolve(root, "handoffs");
  const file = resolve(dir, `${slug}.json`);
  return file.startsWith(dir + sep) ? file : null;
}

export function readHandoffSummary(slug: string, options?: HandoffReadOptions): string | null {
  try {
    if (isCortexReadingOff(options?.dbPath)) return null;
    const file = resolveHandoffPath(slug, options?.sessionsDir);
    if (!file || !existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const data = parsed as Record<string, unknown>;

    const owner = oneLine(data.owner_slot) || "unlocked";
    const expMs = parseExpiry(data.lock_expires_at);
    const nowMs = options?.nowMs ?? Date.now();
    const locked = owner !== "unlocked" && Number.isFinite(expMs) && expMs > nowMs;

    const parts: string[] = [
      locked ? `LOCKED by ${owner}` : (owner === "unlocked" ? "lock: unlocked" : `lock: ${owner} (expired)`),
    ];
    const branch = oneLine(data.branch);
    const sha = oneLine(data.head_sha).slice(0, 12);
    if (branch || sha) parts.push(`${branch || "HEAD"}@${sha || "unknown"}`);
    const verified = oneLine(data.last_verified);
    if (verified) parts.push(`verified: ${verified}`);
    const next = oneLine(data.next_exact_action);
    if (next) parts.push(`next: ${next}`);

    const summary = `Handoff [${slug}]: ${parts.join(" | ")}`;
    return summary.length <= MAX_SUMMARY ? summary : summary.slice(0, MAX_SUMMARY - 3).trimEnd() + "...";
  } catch {
    return null;
  }
}
