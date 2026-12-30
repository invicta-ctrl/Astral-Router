// Astral Router Always-On Cloudflare Worker (D1-backed Skill Catalog + Mandatory Auto-Inline Routing + Bidirectional Sync)
import { createWorkerOAuth, timingSafeSame } from "./oauth";

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta?: { rows_read?: number; rows_written?: number };
}
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run(): Promise<D1Result>;
}
export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

export interface Env {
  DB: D1Database;
  ROUTER_TOKEN: string;
  ROUTER_PUBLIC_HOST?: string;
  ROUTER_GITHUB_CLIENT_ID?: string;
  ROUTER_GITHUB_USER_ID?: string;
}

type SkillRow = {
  slug: string;
  source: string;
  description: string;
  lines: number;
  preferred: number;
  explicit: number;
};

type AasRow = {
  id: string;
  name: string;
  description: string;
  category: string;
};

const MCP_CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
};

const INSTRUCTIONS =
  "MANDATORY SKILL EXECUTION PROTOCOL (Astral Router Cloud): Before any non-trivial task, call route_task FIRST. " +
  "route_task automatically loads the primary matched skill's working instructions inline AND lists any required companion skills. " +
  "You MUST follow the auto-loaded skill, invoke read_skill for every required companion skill before editing code or answering, " +
  "and report loaded skills in your status line. Never treat routed skills as optional suggestions. Skip only for trivial small talk.";

const TOOLS = [
  {
    name: "route_task",
    description:
      "MANDATORY FIRST STEP for any non-trivial task: matches the best non-competing skills (curated packs + automatic AAS long-tail fallback), " +
      "AUTOMATICALLY LOADS the primary skill's instructions inline, and directs you to call read_skill for any required companion skills.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string", description: "1-line summary of what the user wants done" },
        limit: { type: "integer", minimum: 1, maximum: 10 },
        stack: { type: "array", items: { type: "string" } },
        boost: { type: "array", items: { type: "string" } },
        project: { type: "string" },
      },
      required: ["task"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "read_skill",
    description: "Read a skill's SKILL.md from the cloud catalog: <slug> or aas/<id>. Optional 1-based startLine/endLine.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
      required: ["path"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "search_longtail",
    description: "Search the 3,900+ long-tail AAS skill catalog in D1 FTS5. Open a result with read_skill aas/<id>.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 15, default: 5 },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "fs_list",
    description: "Browse the cloud skill catalog by source pack name or overview (omit path).",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "lookup_ref",
    description: "Search synced free programming books, courses, and cheatsheet references.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        maxHits: { type: "integer", minimum: 1, maximum: 50, default: 10 },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: "routing_stats",
    description: "Show cloud catalog counts and recent cross-device routing activity.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
];

const CATEGORIES: [RegExp, string][] = [
  [/\bplan(ning)?\b|\bspec\b|roadmap|brainstorm|requirements|tickets|design doc/, "planning"],
  [/research|investigat|compare|analy[sz]|survey|explore|what.?s working/, "research"],
  [/debug|\bbugs?\b|flaky|crash|failing|broken|stack ?trace|diagnos|\bfix(es|ed|ing)?\b|\berrors?\b|timeout|outage|\b530\b|watchdog|troubleshoot|incident|recover/, "debugging"],
  [/\btdd\b|test[- ]driven|unit tests?|\btests?\b|\be2e\b|playwright|pytest|vitest|coverage|verif(y|ication)|regression/, "testing"],
  [/\bui\b|\bux\b|front.?end|dashboard|landing page|web ?site|web ?page|accessib|a11y|css/, "design"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz|oauth|owasp|harden(ing)?|\bleak(s|ed|ing)?\b|\bpii\b|credential|token|redac|sanitize/, "security"],
  [/code review|review.*(diff|\bpr\b|pull request|changes|code)|\bdiffs?\b|inspect.*(diff|changes|code|file)|bloat|tech(nical)? debt|refactor|\bdirty\b|\baudit\b/, "review"],
  [/\bship\b|deploy|release|open a pr\b|pull request|\bprs?\b|\bcommit(s|ted|ting)?\b|\bpush(ed|ing)?\b|\bbranch(es)?\b|\bmerge\b|worktree|sync.*repo/, "shipping"],
  [/architecture|system design|domain model|schema|router|routing|classifier|pipeline|\bmcp\b|plugin|adapter/, "architecture"],
  [/\bpc\b|on my (pc|computer|machine)|local (file|repo|workspace|folder|git)|astral[- ]?bridge|handoff|pro[- ]?context/, "pc-bridge"],
  [/\brea\b|reverse engineer|ghidra|jadx|\bapk\b|decompile|disassembl|binary analysis/, "rea"],
  [/save (this|research|memory|note)|research.{0,24}save|remember|recall|personal context|past chats?|previous (chat|session|conversation)|astral[- ]?cortex|folio|engram/, "memory"],
];
const CODING_FALLBACK_RE = /implement|coding|\bcode\b|script|function|module|class|\bcli\b|endpoint|feature|widen|improve|optimi[sz]|automate|hook|daemon|skill/;

const HINTS: [RegExp, string][] = [
  [/debug|\bbugs?\b|flaky|crash|\bfail(s|ed|ing|ure)?\b|\bbroken\b|stack ?trace|\bfix (it|this|the (bug|error|problem|issue))\b/, "systematic-debugging"],
  [/\btdd\b|test[- ]driven|unit tests?|tests? first/, "test-driven-development"],
  [/brainstorm|new feature|ideat/, "brainstorming"],
  [/\bplan(ning)?\b|implementation plan|step[- ]by[- ]step/, "writing-plans"],
  [/\b(a|the) (spec|prd)\b|write (up )?(the )?requirements/, "to-spec"],
  [/deep research|research report|\bcompare\b|pros and cons/, "research-deep research-report"],
  [/code review|review.*(diff|\bpr\b|pull request|changes|code)/, "review ponytail-review"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz|oauth|owasp|harden|\bleak/, "security-review"],
  [/\bprove\b|double.?check|before (saying|claiming)|verif/, "verification-before-completion"],
  [/\bdeploy|\brelease\b|\bship\b/, "land-and-deploy"],
  [/\bui\b|\bux\b|front.?end|dashboard|landing page|redesign/, "ui-ux-pro-max"],
  [/architecture|refactor/, "codebase-design improve-codebase-architecture"],
  [/\bmcp\b/, "mcp-builder"],
  [/commit|push|branch|merge|worktree/, "addyosmani/git-workflow-and-versioning"],
];

const FACET_ANCHORS: Record<string, string[]> = {
  planning: ["writing-plans", "brainstorming", "to-spec"],
  research: ["research-deep", "research-report"],
  debugging: ["systematic-debugging"],
  testing: ["test-driven-development", "verification-before-completion"],
  design: ["ui-ux-pro-max", "hallmark", "impeccable"],
  security: ["security-review"],
  review: ["review", "ponytail-audit"],
  shipping: ["addyosmani/git-workflow-and-versioning", "land-and-deploy", "verification-before-completion"],
  architecture: ["codebase-design", "improve-codebase-architecture", "mcp-builder"],
  coding: ["verification-before-completion", "ponytail-audit"],
};

const STOP = /^(a|an|and|are|as|at|be|by|for|from|how|i|in|into|is|it|its|me|my|of|on|or|our|that|the|this|to|use|we|when|with|you|your)$/;

function tokenize(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
      .filter((w) => w.length > 1 && !STOP.test(w))
      .map((w) => (w.length > 3 ? w.replace(/(ing|ed|s)$/, "").replace(/e$/, "") : w)),
  );
}

export function detectCategories(task: string): string[] {
  const text = task.toLowerCase();
  const out: string[] = [];
  for (const [pattern, cat] of CATEGORIES) if (pattern.test(text)) out.push(cat);
  const hasDomain = out.some((c) => c !== "pc-bridge" && c !== "rea" && c !== "memory");
  if (!hasDomain && CODING_FALLBACK_RE.test(text)) out.push("coding");
  return out;
}

function ftsQuery(raw: string): string {
  const terms = (raw.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 1 && !STOP.test(w)).slice(0, 8);
  return terms.map((t) => `"${t}"*`).join(" OR ");
}

function sliceLines(content: string, startLine?: number, endLine?: number): { text: string; truncated: boolean } {
  const lines = content.split(/\r?\n/);
  const s = Math.max(1, startLine ?? 1);
  const e = Math.min(lines.length, endLine ?? lines.length);
  const sliced = lines.slice(s - 1, e).join("\n");
  return { text: sliced, truncated: e < lines.length };
}

function jsonRpc(id: unknown, result: unknown) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...MCP_CORS },
  });
}

function jsonRpcError(id: unknown, code: number, message: string) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...MCP_CORS },
  });
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

type CachedStats = { skills: number; aas: number; refs: number };
/** What every request needs from the meta table: read as one query, then kept in memory. */
type CatalogMeta = { hash: string; stats: CachedStats; partners: Record<string, string[]> };
let metaCache: { at: number; meta: CatalogMeta } | null = null;
let skillsCache: { hash: string; rows: SkillRow[] } | null = null;
const CACHE_TTL_MS = 5 * 60_000;

function parsed<T>(value: string | undefined, fallback: T): T {
  if (!value) return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
}

async function getMeta(db: D1Database): Promise<CatalogMeta> {
  const now = Date.now();
  if (metaCache && now - metaCache.at < CACHE_TTL_MS) return metaCache.meta;
  const rows = await db.prepare("SELECT key, value FROM meta WHERE key IN ('catalog_hash', 'stats', 'partners')")
    .all<{ key: string; value: string }>().then((r) => r.results, () => []);
  const value = (key: string) => rows.find((r) => r.key === key)?.value;
  const meta: CatalogMeta = {
    hash: value("catalog_hash") ?? "",
    stats: parsed(value("stats"), { skills: 0, aas: 0, refs: 0 }),
    partners: parsed(value("partners"), {}),
  };
  metaCache = { at: now, meta };
  return meta;
}

/** The whole skill list is read again only when the catalog changed, not every five minutes. */
async function getCachedSkills(db: D1Database): Promise<SkillRow[]> {
  const { hash } = await getMeta(db);
  if (skillsCache?.hash === hash) return skillsCache.rows;
  const { results } = await db
    .prepare("SELECT slug, source, description, lines, preferred, explicit FROM skills")
    .all<SkillRow>();
  skillsCache = { hash, rows: results };
  return results;
}

// ---- the day's write limit ----
// D1's free plan allows 100,000 written rows a day for the whole account, and past that every database on it stops until
// 00:00 UTC. This Worker stops well before, and what is left waits for the next day.
const MAX_DAILY_WRITES = 30_000;
/** Learning stops first, so that it never uses up what a small catalog update needs. A whole new catalog takes about 14,000. */
const MAX_DAILY_LEARNING_WRITES = 20_000;
const MAX_ROWS_PER_PUSH = 50;
const SAME_EVENT_MS = 30 * 60_000; // the router counts one use of a skill in this time anyway
const today = () => new Date().toISOString().slice(0, 10);

async function writtenToday(db: D1Database): Promise<number> {
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'writes'").first<{ value: string }>();
  const used = parsed(row?.value, { day: "", rows: 0 });
  return used.day === today() ? used.rows : 0;
}

/** Runs the statements and adds the rows D1 says they wrote to the day's count. */
async function write(db: D1Database, stmts: D1PreparedStatement[]): Promise<void> {
  if (!stmts.length) return;
  const results = await db.batch(stmts);
  const rows = results.reduce((sum, r) => sum + (r.meta?.rows_written ?? 1), 1); // and one for the count itself
  await db.prepare(
    "INSERT INTO meta (key, value) VALUES ('writes', json_object('day', ?1, 'rows', ?2)) ON CONFLICT(key) DO UPDATE SET value = " +
      "json_object('day', ?1, 'rows', ?2 + CASE WHEN json_extract(value, '$.day') = ?1 THEN json_extract(value, '$.rows') ELSE 0 END)",
  ).bind(today(), rows).run();
}

const setMeta = (db: D1Database, key: string, value: string) =>
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value IS NOT excluded.value")
    .bind(key, value);

const recentEvents = new Map<string, number>();

/** Notes a use for the PC to learn from. It must never fail a route or a read, so any trouble means nothing is noted. */
async function noteEvent(db: D1Database, kind: "route" | "read", client: string, project: string, words: string, skills: string) {
  const now = Date.now();
  const key = [kind, client, project, words, skills].join("\0");
  if (now - (recentEvents.get(key) ?? 0) < SAME_EVENT_MS) return;
  try {
    if ((await writtenToday(db)) >= MAX_DAILY_LEARNING_WRITES) return;
    await write(db, [
      db.prepare("INSERT INTO learning_events (kind, client, project, words, skills, at, pulled) VALUES (?, ?, ?, ?, ?, ?, 0)")
        .bind(kind, client, project, words, skills, now),
    ]);
    if (recentEvents.size >= 500) recentEvents.clear();
    recentEvents.set(key, now);
  } catch { /* over a limit or busy: the skill still opens */ }
}

async function handleRouteTask(
  db: D1Database,
  args: { task: string; limit?: number; stack?: string[]; boost?: string[]; project?: string },
  client: string,
): Promise<string> {
  const task = String(args.task ?? "").trim();
  if (!task) return "Task description is required.";
  const maxPicks = Math.min(10, Math.max(1, args.limit ?? 5));
  const categories = detectCategories(task);
  const text = task.toLowerCase();
  const asked = tokenize(text);
  const tech = tokenize((args.stack ?? []).join(" "));
  const boost = new Set(args.boost ?? []);

  const hintScores = new Map<string, number>();
  for (const [pattern, slugs] of HINTS) {
    if (pattern.test(text)) {
      slugs.split(" ").forEach((slug, i) => hintScores.set(slug, (hintScores.get(slug) ?? 0) + 8 - i));
    }
  }

  const allSkills = await getCachedSkills(db);

  const scored: Array<{ s: SkillRow; score: number }> = [];
  const prose = /caveman|cave[ -]?mode|terse[ -]prose/.test(text);
  for (const s of allSkills) {
    if (s.explicit && !prose && !text.includes(s.slug.toLowerCase())) continue;
    const baseName = s.slug.slice(s.slug.lastIndexOf("/") + 1);
    const slugW = tokenize(baseName);
    const descW = tokenize(`${baseName} ${s.description}`);
    let kw = 0;
    for (const w of asked) {
      if (slugW.has(w)) kw += 3;
      else if (descW.has(w)) kw += 1.2;
    }
    const hint = hintScores.get(s.slug) ?? 0;
    if (hint + kw < 2.2) continue;
    let score = hint + kw;
    if (s.preferred) score *= 1.15;
    for (const tw of tech) if (descW.has(tw)) { score += 1.5; break; }
    if (boost.has(s.source)) score += 2;
    scored.push({ s, score });
  }
  scored.sort((a, b) => b.score - a.score || a.s.slug.localeCompare(b.s.slug));

  const chosen: SkillRow[] = [];
  const seenBase = new Set<string>();
  const top = scored[0]?.score ?? 0;
  for (const { s, score } of scored) {
    if (chosen.length >= maxPicks) break;
    if (chosen.length > 0 && score < Math.max(4, top * 0.6)) continue;
    const b = s.slug.slice(s.slug.lastIndexOf("/") + 1);
    if (seenBase.has(b)) continue;
    seenBase.add(b);
    chosen.push(s);
  }

  let aasHits: AasRow[] = [];
  if (!chosen.length) {
    const q = ftsQuery(task);
    if (q) {
      try {
        const res = await db
          .prepare("SELECT a.id, a.name, a.description, a.category FROM aas_fts f JOIN aas_skills a ON a.id = f.id WHERE aas_fts MATCH ? LIMIT 3")
          .bind(q)
          .all<AasRow>();
        aasHits = res.results;
      } catch {
        // fallback below
      }
    }
    if (!aasHits.length && categories.length) {
      for (const cat of categories) {
        const anchors = FACET_ANCHORS[cat] ?? [];
        const match = allSkills.find((s) => anchors.includes(s.slug));
        if (match) { chosen.push(match); break; }
      }
    }
  }

  if (!chosen.length && !aasHits.length) {
    return "No skill matches this task. Try search_longtail for niche topics, or browse with fs_list.";
  }

  const primaryPath = chosen[0]?.slug ?? `aas/${aasHits[0]!.id}`;
  const pickSlugs = chosen.length ? chosen.map((s) => s.slug) : aasHits.map((a) => `aas/${a.id}`);

  // For the PC to learn from at its next sync
  await noteEvent(db, "route", client, String(args.project ?? ""), [...asked].slice(0, 25).join(" "), pickSlugs.join("\n"));

  // Auto-inline primary skill instructions directly from D1
  let inlined = "";
  if (primaryPath.startsWith("aas/")) {
    const row = await db.prepare("SELECT content FROM aas_skills WHERE id = ?").bind(primaryPath.slice(4)).first<{ content: string }>();
    if (row?.content) {
      const { text: body, truncated } = sliceLines(row.content, 1, 120);
      const clipped = body.length > 6000 ? body.slice(0, 6000).trimEnd() : body;
      const tail = truncated || body.length > 6000 ? `\n\n[Truncated — call read_skill(path: "${primaryPath}", startLine: 121) for the rest]` : "";
      inlined = `## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW): ${primaryPath}\n${clipped}${tail}`;
    }
  } else {
    const row = await db.prepare("SELECT content FROM skills WHERE slug = ?").bind(primaryPath).first<{ content: string }>();
    if (row?.content) {
      const { text: body, truncated } = sliceLines(row.content, 1, 120);
      const clipped = body.length > 6000 ? body.slice(0, 6000).trimEnd() : body;
      const tail = truncated || body.length > 6000 ? `\n\n[Truncated — call read_skill(path: "${primaryPath}", startLine: 121) for the rest]` : "";
      inlined = `## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW): ${primaryPath}\n${clipped}${tail}`;
    }
  }

  const header = `[Astral Router Cloud | categories: ${categories.join(", ") || "general"} | picks: ${pickSlugs.join(", ")} | auto_loaded: ${primaryPath}]`;
  const blocks = [header];
  if (inlined) blocks.push(inlined);

  if (chosen.length > 1) {
    blocks.push(
      `## REQUIRED COMPANION SKILLS — CALL read_skill NOW BEFORE EDITING OR ANSWERING:\n` +
        chosen.slice(1).map((s) => `- ${s.slug} (${s.source}, ${s.lines} lines): ${s.description.slice(0, 180)}\n  read_skill path: ${s.slug}`).join("\n"),
    );
  } else if (aasHits.length > 1) {
    blocks.push(
      `## REQUIRED COMPANION SKILLS (AAS LONG-TAIL) — CALL read_skill NOW:\n` +
        aasHits.slice(1).map((a) => `- aas/${a.id}: ${a.description.slice(0, 180)}\n  read_skill path: aas/${a.id}`).join("\n"),
    );
  }
  // Learned on the PC from skills opened together again and again: offered beside the picks, never picked for it.
  const { partners } = await getMeta(db);
  const tied = [...new Set(chosen.flatMap((s) => partners[s.slug] ?? []))]
    .flatMap((slug) => allSkills.find((s) => s.slug === slug && !s.explicit && !seenBase.has(slug.slice(slug.lastIndexOf("/") + 1))) ?? [])
    .slice(0, 2);
  if (tied.length) {
    blocks.push(`## OFTEN USED TOGETHER WITH THESE (optional):\n${tied.map((s) => `- ${s.slug}: ${s.description.slice(0, 180)}`).join("\n")}`);
  }
  return blocks.join("\n\n");
}

async function handleReadSkill(
  db: D1Database,
  args: { path: string; startLine?: number; endLine?: number },
  client: string,
): Promise<{ text: string; isError?: boolean }> {
  const clean = String(args.path ?? "").replace(/^skill:\/\//, "").replace(/\/SKILL\.md$/i, "").trim();
  if (!clean || clean.includes("..")) return { text: "Invalid skill path.", isError: true };
  let content: string | null = null;
  let source = "cloud";
  if (clean.startsWith("aas/")) {
    const id = clean.slice(4);
    const row = await db.prepare("SELECT content FROM aas_skills WHERE id = ?").bind(id).first<{ content: string }>();
    content = row?.content ?? null;
    source = "aas";
  } else {
    const row = await db.prepare("SELECT source, content FROM skills WHERE slug = ?").bind(clean).first<{ source: string; content: string }>();
    content = row?.content ?? null;
    if (row?.source) source = row.source;
  }
  if (!content) return { text: `Skill not found in cloud catalog: ${clean}. Run sync-cloud from your PC or check fs_list.`, isError: true };

  await noteEvent(db, "read", client, "", "", clean);

  const { text } = sliceLines(content, args.startLine, args.endLine);
  return { text: `<!-- SOURCE: ${source} (Astral Router Cloud) -->\n${text}` };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const token = (env.ROUTER_TOKEN ?? "").trim();
    if (token.length < 32) return new Response("Router Worker misconfigured: ROUTER_TOKEN required", { status: 500 });

    const ghClient = (env.ROUTER_GITHUB_CLIENT_ID ?? "").trim();
    const ghUser = Number((env.ROUTER_GITHUB_USER_ID ?? "").trim());
    const github = ghClient && Number.isFinite(ghUser) && ghUser > 0
      ? { clientId: ghClient, userId: ghUser }
      : undefined;
    const publicHost = env.ROUTER_PUBLIC_HOST || new URL(request.url).host;
    const oauth = createWorkerOAuth({
      token,
      publicHost,
      resourceName: "Astral Router",
      keyPrefix: "astral-router",
      tokenLabel: "ASTRAL_ROUTER_TOKEN",
      github,
    });

    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/health") {
      // Zero COUNT(*) table scans: reads 3 cached meta rows on cold start, 0 D1 rows when warm.
      const { stats } = await getMeta(env.DB);
      return Response.json({
        status: "ok",
        name: "astral-router",
        mode: "cloudflare-worker",
        skills: stats.skills,
        aas: stats.aas,
      });
    }

    const oauthResp = oauth.handle(request);
    if (oauthResp) return oauthResp;

    // ---- PC <-> Cloud Bidirectional Sync API (strictly static ROUTER_TOKEN Bearer) ----
    if (pathname.startsWith("/api/sync/")) {
      const sent = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!sent || !timingSafeSame(sent, token)) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (pathname === "/api/sync/state" && request.method === "GET") {
        metaCache = null;
        const meta = await getMeta(env.DB);
        return Response.json({ catalog_hash: meta.hash, stats: meta.stats, partners: meta.partners });
      }
      if (pathname === "/api/sync/state" && request.method === "POST") {
        const body = (await request.json()) as { catalog_hash?: string; stats?: CachedStats; partners?: Record<string, string[]> };
        const stmts: D1PreparedStatement[] = [];
        if (typeof body.catalog_hash === "string") stmts.push(setMeta(env.DB, "catalog_hash", body.catalog_hash));
        if (body.stats) stmts.push(setMeta(env.DB, "stats", JSON.stringify(body.stats)));
        if (body.partners) stmts.push(setMeta(env.DB, "partners", JSON.stringify(body.partners)));
        await write(env.DB, stmts);
        metaCache = null;
        return Response.json({ ok: true });
      }
      if (pathname === "/api/sync/manifest" && request.method === "GET") {
        const skillsRes = await env.DB.prepare("SELECT slug, sha256 FROM skills").all<{ slug: string; sha256: string }>();
        const aasRes = await env.DB.prepare("SELECT id, sha256 FROM aas_skills").all<{ id: string; sha256: string }>();
        const refsRes = await env.DB.prepare("SELECT id, sha256 FROM refs").all<{ id: string; sha256: string }>();
        return Response.json({
          skills: Object.fromEntries(skillsRes.results.map((r) => [r.slug, r.sha256])),
          aas: Object.fromEntries(aasRes.results.map((r) => [r.id, r.sha256])),
          refs: Object.fromEntries(refsRes.results.map((r) => [r.id, r.sha256])),
        });
      }
      if (pathname === "/api/sync/upsert" && request.method === "POST") {
        const body = (await request.json()) as {
          skills?: Array<SkillRow & { content: string; sha256: string }>;
          aas?: Array<AasRow & { content: string; sha256: string }>;
          refs?: Array<{ id: string; content: string; sha256: string }>;
          catalog_hash?: string;
          stats?: CachedStats;
        };
        if ((body.skills?.length ?? 0) + (body.aas?.length ?? 0) + (body.refs?.length ?? 0) > MAX_ROWS_PER_PUSH) {
          return Response.json({ error: "TOO_MANY", message: `Send at most ${MAX_ROWS_PER_PUSH} at a time.` }, { status: 413 });
        }
        if ((await writtenToday(env.DB)) >= MAX_DAILY_WRITES) {
          return Response.json({ error: "DAILY_WRITE_LIMIT", message: "Today's write limit is reached. The rest can go after 00:00 UTC." }, { status: 429 });
        }
        const nowIso = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [];
        for (const s of body.skills ?? []) {
          // O(1) FTS5 delete via rowid (NEVER WHERE slug = ? on UNINDEXED column, which causes O(N^2) table scans!)
          stmts.push(env.DB.prepare("DELETE FROM skills_fts WHERE rowid = (SELECT rowid FROM skills WHERE slug = ?)").bind(s.slug));
          stmts.push(
            env.DB.prepare(
              "INSERT INTO skills (slug, source, description, lines, preferred, explicit, content, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(slug) DO UPDATE SET source=excluded.source, description=excluded.description, lines=excluded.lines, preferred=excluded.preferred, explicit=excluded.explicit, content=excluded.content, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(s.slug, s.source, s.description, s.lines, s.preferred ? 1 : 0, s.explicit ? 1 : 0, s.content, s.sha256, nowIso),
          );
          stmts.push(
            env.DB.prepare("INSERT INTO skills_fts (rowid, slug, source, description) SELECT rowid, slug, source, description FROM skills WHERE slug = ?")
              .bind(s.slug),
          );
        }
        for (const a of body.aas ?? []) {
          stmts.push(env.DB.prepare("DELETE FROM aas_fts WHERE rowid = (SELECT rowid FROM aas_skills WHERE id = ?)").bind(a.id));
          stmts.push(
            env.DB.prepare(
              "INSERT INTO aas_skills (id, name, description, category, content, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
                "ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, category=excluded.category, content=excluded.content, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(a.id, a.name, a.description, a.category ?? "", a.content ?? "", a.sha256, nowIso),
          );
          stmts.push(
            env.DB.prepare("INSERT INTO aas_fts (rowid, id, name, description, category) SELECT rowid, id, name, description, category FROM aas_skills WHERE id = ?")
              .bind(a.id),
          );
        }
        for (const r of body.refs ?? []) {
          stmts.push(
            env.DB.prepare(
              "INSERT INTO refs (id, content, sha256, updated_at) VALUES (?, ?, ?, ?) " +
                "ON CONFLICT(id) DO UPDATE SET content=excluded.content, sha256=excluded.sha256, updated_at=excluded.updated_at",
            ).bind(r.id, r.content, r.sha256, nowIso),
          );
        }
        if (typeof body.catalog_hash === "string") stmts.push(setMeta(env.DB, "catalog_hash", body.catalog_hash));
        if (body.stats) stmts.push(setMeta(env.DB, "stats", JSON.stringify(body.stats)));
        await write(env.DB, stmts);
        metaCache = null;
        skillsCache = null;
        return Response.json({
          ok: true,
          upserted: { skills: body.skills?.length ?? 0, aas: body.aas?.length ?? 0, refs: body.refs?.length ?? 0 },
        });
      }
      if (pathname === "/api/sync/events" && request.method === "GET") {
        const res = await env.DB
          .prepare("SELECT id, kind, client, project, words, skills, at FROM learning_events WHERE pulled = 0 ORDER BY id ASC LIMIT 200")
          .all();
        return Response.json({ events: res.results });
      }
      if (pathname === "/api/sync/events/ack" && request.method === "POST") {
        const { ids } = (await request.json()) as { ids?: number[] };
        const cleanIds = (ids ?? []).filter((n) => Number.isInteger(n) && n > 0);
        if (cleanIds.length) {
          // Deleted, not marked: the PC has them now, and here they would only pile up.
          await write(env.DB, [
            env.DB.prepare("DELETE FROM learning_events WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(cleanIds)),
            env.DB.prepare("DELETE FROM learning_events WHERE pulled = 1"),
          ]);
        }
        return Response.json({ ok: true, acked: cleanIds.length });
      }
      return new Response("Not found", { status: 404 });
    }

    // ---- MCP Endpoint (Always-On: accepts both /mcp and bare root /) ----
    if (pathname !== "/mcp" && pathname !== "/") return new Response("Not found", { status: 404 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: MCP_CORS });

    const denied = oauth.guard(request);
    if (denied) return denied;

    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST, OPTIONS", ...MCP_CORS } });
    }

    let body: { id?: unknown; method?: string; params?: Record<string, unknown> };
    try {
      body = (await request.json()) as { id?: unknown; method?: string; params?: Record<string, unknown> };
    } catch {
      return new Response("Invalid JSON", { status: 400, headers: MCP_CORS });
    }

    const { id, method, params = {} } = body;
    if (typeof method === "string" && method.startsWith("notifications/")) {
      return new Response(null, { status: 202, headers: MCP_CORS });
    }
    if (method === "ping") return jsonRpc(id, {});
    if (method === "initialize") {
      return jsonRpc(id, {
        protocolVersion: (params.protocolVersion as string) || "2025-03-26",
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: {} },
        serverInfo: { name: "astral-router", title: "Astral Router", version: "2.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    if (method === "tools/list") return jsonRpc(id, { tools: TOOLS });
    if (method === "resources/list") return jsonRpc(id, { resources: [] });
    if (method === "resources/templates/list") return jsonRpc(id, { resourceTemplates: [] });
    if (method === "prompts/list") return jsonRpc(id, { prompts: [] });

    if (method === "tools/call") {
      const name = String(params.name ?? "");
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const client = oauth.clientOf(request);

      if (name === "route_task") {
        const text = await handleRouteTask(env.DB, args as { task: string; limit?: number; stack?: string[]; boost?: string[]; project?: string }, client);
        return jsonRpc(id, textResult(text));
      }
      if (name === "read_skill") {
        const res = await handleReadSkill(env.DB, args as { path: string; startLine?: number; endLine?: number }, client);
        return jsonRpc(id, textResult(res.text, Boolean(res.isError)));
      }
      if (name === "search_longtail") {
        const q = ftsQuery(String(args.query ?? ""));
        const lim = Math.min(15, Math.max(1, Number(args.limit ?? 5)));
        if (!q) return jsonRpc(id, textResult("No long-tail matches."));
        const res = await env.DB
          .prepare("SELECT a.id, a.description FROM aas_fts f JOIN aas_skills a ON a.id = f.id WHERE aas_fts MATCH ? LIMIT ?")
          .bind(q, lim)
          .all<{ id: string; description: string }>();
        const out = res.results.length
          ? res.results.map((r) => `aas/${r.id} — ${r.description}`).join("\n")
          : "No long-tail matches.";
        return jsonRpc(id, textResult(out));
      }
      if (name === "fs_list") {
        const p = String(args.path ?? "").trim();
        const list = await getCachedSkills(env.DB);
        if (!p) {
          const counts = new Map<string, number>();
          for (const s of list) counts.set(s.source, (counts.get(s.source) ?? 0) + 1);
          const lines = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([source, n]) => `${source}: ${n} skills`);
          lines.push(`aas: ${(await getMeta(env.DB)).stats.aas} long-tail skills (use search_longtail)`);
          return jsonRpc(id, textResult(lines.join("\n")));
        }
        const slugs = list.filter((s) => s.source === p).map((s) => s.slug).sort().slice(0, 200);
        return jsonRpc(id, textResult(slugs.length ? slugs.join("\n") : `No skills under "${p}".`));
      }
      if (name === "lookup_ref") {
        const query = String(args.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
        const maxHits = Math.min(50, Math.max(1, Number(args.maxHits ?? 10)));
        if (!query.length) return jsonRpc(id, textResult("Empty query.", true));
        const rows = await env.DB.prepare("SELECT id, content FROM refs").all<{ id: string; content: string }>();
        const hits: string[] = [];
        for (const r of rows.results) {
          const lines = r.content.split(/\r?\n/);
          for (let i = 0; i < lines.length && hits.length < maxHits; i++) {
            const low = lines[i]!.toLowerCase();
            if (query.every((w) => low.includes(w))) hits.push(`${r.id}:${i + 1} ${lines[i]!.trim()}`);
          }
        }
        return jsonRpc(id, textResult(hits.length ? hits.join("\n") : "No matches."));
      }
      if (name === "routing_stats") {
        const { stats } = await getMeta(env.DB);
        const written = await writtenToday(env.DB);
        const pend = await env.DB.prepare("SELECT COUNT(*) AS n FROM learning_events WHERE pulled = 0").first<{ n: number }>();
        return jsonRpc(
          id,
          textResult(
            `Astral Router Cloud:\n- Primary skills: ${stats.skills}\n- AAS long-tail skills: ${stats.aas}\n- Pending cloud learning events: ${pend?.n ?? 0}\n- Database rows written today: ${written} of ${MAX_DAILY_WRITES}`,
          ),
        );
      }
      return jsonRpc(id, textResult(`Unknown tool "${name}".`, true));
    }

    return jsonRpcError(id ?? null, -32601, `Method not found: ${String(method ?? "")}`);
  },
};
