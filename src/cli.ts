// Editor hooks: session-start, context <cwd>, route. A hook must never fail, so every path exits 0.
// Modules are imported lazily so that a broken one is caught here too.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export {};

/** The hook's JSON from stdin; {} when there is none or it is not an object. */
async function hookInput(): Promise<{ cwd?: unknown; prompt?: unknown }> {
  if (process.stdin.isTTY) return {};
  try {
    const text = await Promise.race([Bun.stdin.text(), Bun.sleep(2000).then(() => "")]);
    return JSON.parse(text.replace(/^\uFEFF/, "")) ?? {};
  } catch {
    return {};
  }
}

const MAX_ROUTE_OUTPUT = 420;
const MAX_BACKEND_DELTA = 220;

function parseTimestampMs(v: unknown): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === "string" && v.trim()) return Date.parse(v.trim());
  return NaN;
}

function readJsonFile(
  fs: typeof import("node:fs"),
  file: string | null,
): Record<string, unknown> | null {
  if (!file) return null;
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function readBackendDelta(activeSlug?: string): Promise<string | null> {
  if (activeSlug === "astral-backend") return null;
  const fs = await import("node:fs");
  const { resolveHandoffPath } = await import("./memory/handoff-readonly");
  const { scrubBusSecrets } = await import("./bus");
  const backend = readJsonFile(fs, resolveHandoffPath("astral-backend"));
  if (!backend) return null;
  const backendMs = parseTimestampMs(backend.updated_at);
  if (!Number.isFinite(backendMs)) return null;
  if (activeSlug) {
    const active = readJsonFile(fs, resolveHandoffPath(activeSlug));
    const activeMs = active ? parseTimestampMs(active.updated_at) : NaN;
    if (Number.isFinite(activeMs) && backendMs <= activeMs) return null;
  }
  const scrubPaths = (s: string) =>
    s
      .replace(/\\\\[^\\\s|;,]+\\[^\\\s|;,]+(?:\\[^|;,"')\r\n]*)?/g, (m) => "[path]" + (/\s+$/.exec(m)?.[0] ?? ""))
      .replace(/\b[A-Za-z]:[\\/][^|;,"')\r\n]+/g, (m) => "[path]" + (/\s+$/.exec(m)?.[0] ?? ""))
      .replace(/(?<![A-Za-z0-9_.:/-])\/(?:Users|home|var|etc)\/[^\s|;,"')\r\n]+/g, "[path]");
  const clean = (v: unknown) =>
    typeof v === "string"
      ? scrubPaths(scrubBusSecrets(v.replace(/\s+/g, " ").trim()))
      : "";
  const head = clean(backend.head_sha);
  const verified = clean(backend.last_verified);
  const next = clean(backend.next_exact_action);
  const parts = [head && `head=${head}`, verified && `verified=${verified}`, next && `next=${next}`].filter(Boolean);
  if (!parts.length) return null;
  const line = `Backend delta (astral-backend): ${parts.join(" | ")}`;
  return line.length <= MAX_BACKEND_DELTA ? line : line.slice(0, MAX_BACKEND_DELTA - 3).trimEnd() + "...";
}

async function route(prompt: string, cwd: string) {
  const text = prompt.trim();
  // Skip ONLY empty input, slash commands, and leading internal system/subagent echoes.
  // Short valid prompts ("hi", "explain mutexes", "quick sanity check") and user questions mentioning tags still receive mandatory skills.
  if (!text || text.startsWith("/")) return "";
  if (/^\s*(?:(?:Another session sent a message:\s*)?<(?:task-notification|agent-message|cross-session-message|ci-monitor-event|side-sessions-event)\b|\[SYSTEM NOTIFICATION)/.test(text)) return "";
  if (!text.includes("/")) process.env.ASTRAL_HOOK_ONLY = "1";
  const routerPath = "./router"; // optional: not a literal, so type checking does not depend on it
  const dataPath = resolve(process.env.ASTRAL_DATA || join(import.meta.dir, "..", "data"));
  const hasMemoryDb = existsSync(join(dataPath, "memory.db"));
  const [
    { setBusyMs },
    { lookupFreshProject, registerProject },
    { isCortexReadingOff, queryCortexReadOnly },
    { countBusUnread },
    routerMod,
    learnMod,
  ] = await Promise.all([
    import("./memory/db"),
    import("./memory/projects"),
    import("./memory/cortex-readonly"),
    import("./bus"),
    import(routerPath).catch(() => null),
    import("./learn").catch(() => null),
  ]);
  setBusyMs(50);
  let project: ReturnType<typeof registerProject>;
  try {
    project = lookupFreshProject(cwd) ?? registerProject(cwd);
  } catch (error) {
    console.error(`astral: ${(error as Error).message}`); // skills and global notes still apply
  }
  const cortex = queryCortexReadOnly(text, project?.slug);
  // Fail-closed: if Cortex reading_off === true (or cortex.sqlite is unreadable/corrupt), emit 0 notes and 0 bus count.
  const readingOff = cortex.blocked || (!cortex.available && isCortexReadingOff());
  // Lazy-import memory/store only when Cortex has no hits (saves cold-start module parse on the common path).
  const count = readingOff
    ? 0
    : cortex.available && cortex.count > 0
      ? cortex.count
      : hasMemoryDb
        ? (await import("./memory/store")).countRelevant(text, project?.slug)
        : 0;
  const unread = readingOff ? 0 : countBusUnread(project?.slug);
  let slugs: string[] = [];
  let bareSlugs: string[] = [];
  const picked: { depth: "light" | "standard" | "full" } = { depth: "standard" };
  // a bare name says too little to be opened: a few words of what the skill is for go with it
  const gist = (about: string) => (about.length > 70 ? about.slice(0, 70).replace(/\s+\S*$/, "") + "..." : about).replace(/[;()]/g, ",");
  if (routerMod && learnMod) {
    try {
      const { route: find, SUGGEST } = routerMod;
      const { learnedRoute } = learnMod;
      const options = {
        ...SUGGEST,
        stack: project?.stack,
        boost: project?.preferredPacks,
        onPick: (_chosen: unknown, meta?: { depth?: "light" | "standard" | "full" }) => {
          if (meta?.depth) picked.depth = meta.depth;
        },
      };
      const found = learnedRoute(text, options, project, "hook", (o: unknown) => find(text, o));
      bareSlugs = found.slice(0, SUGGEST.limit).map((s: { slug: string }) => s.slug);
      slugs = found.slice(0, SUGGEST.limit).map((s: { slug: string; description: string }) => `${s.slug} (${gist(s.description)})`);
    } catch {
      // no router, no suggestion
    }
  }
  const noteHint = count ? `${count > 20 ? "20+" : count} relevant stored note${count === 1 ? "" : "s"} (memory_search)` : "";
  const body = picked.depth === "light" && bareSlugs.length
    ? `Astral Router (advisory/light): optional fallback [${bareSlugs[0]}] — answer directly.${noteHint ? ` ${noteHint}.` : ""}`
    : (() => {
        const parts = [
          slugs.length && `MANDATORY skills that fit: ${slugs.join(", ")} — call route_task BEFORE acting`,
          noteHint,
        ].filter(Boolean);
        return parts.length ? `Astral Router: ${parts.join("; ")}.` : "";
      })();
  if (unread > 0) {
    const prefix = `[BUS:${unread} unread -> call agent_inbox] `;
    if (!body) return prefix.trimEnd();
    const room = MAX_ROUTE_OUTPUT - prefix.length;
    return room > 0 ? prefix + body.slice(0, room) : prefix.trimEnd();
  }
  return body ? body.slice(0, MAX_ROUTE_OUTPUT) : "";
}

async function run() {
  const [command, argument] = process.argv.slice(2);
  if (command !== "route") (await import("./memory/db")).setBusyMs(500);
  if (command === "context") {
    const { context } = await import("./memory/store");
    return context(argument || process.cwd());
  }
  if (command !== "session-start" && command !== "route") {
    console.error("usage: cli.ts session-start | context <cwd> | route");
    return "";
  }
  const input = await hookInput();
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  if (command === "route") return typeof input.prompt === "string" ? route(input.prompt, cwd) : "";
  const { registerProject } = await import("./memory/projects");
  const { cortexSessionContextReadOnly } = await import("./memory/cortex-readonly");
  const { readHandoffSummary } = await import("./memory/handoff-readonly");
  const { countBusUnread } = await import("./bus");
  let slug: string | undefined;
  try { slug = registerProject(cwd)?.slug; } catch { /* ignore */ }
  const cortexCtx = cortexSessionContextReadOnly(slug);
  if (cortexCtx.blocked) return "";
  const handoff = slug ? readHandoffSummary(slug) : null;
  const backendDelta = await readBackendDelta(slug);
  const unread = countBusUnread(slug);
  const busLine = unread > 0 ? `Astral Bus: bus_unread=${unread} (call agent_inbox)`.slice(0, 80) : null;
  if (cortexCtx.available && cortexCtx.summary) return [handoff, backendDelta, busLine, cortexCtx.summary].filter(Boolean).join("\n");
  const { context } = await import("./memory/store");
  return [handoff, backendDelta, busLine, context(cwd)].filter(Boolean).join("\n");
}

let output = "";
try {
  output = await run();
} catch (error) {
  console.error(`astral: ${error instanceof Error ? error.message : error}`);
}
// exit explicitly: an unfinished stdin read or an imported module must not keep the hook waiting
process.stdout.write(output ? output + "\n" : "", () => process.exit(0));
