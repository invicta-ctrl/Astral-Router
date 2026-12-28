// Astral Router Always-On Cloudflare Worker (D1-backed Skill Catalog + Mandatory Auto-Inline Routing + Bidirectional Sync)
import { createWorkerOAuth, timingSafeSame } from "./oauth";

export interface D1Result<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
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
let statsCache: { at: number; stats: CachedStats } | null = null;
let skillsCache: { at: number; rows: SkillRow[] } | null = null;
const CACHE_TTL_MS = 5 * 60_000;

async function getCachedStats(db: D1Database): Promise<CachedStats> {
  const now = Date.now();
  if (statsCache && now - statsCache.at < CACHE_TTL_MS) return statsCache.stats;
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'stats'").first<{ value: string }>().catch(() => null);
  let stats: CachedStats = { skills: 0, aas: 0, refs: 0 };
  if (row?.value) {
    try { stats = JSON.parse(row.value) as CachedStats; } catch { /* fallback */ }
  }
  statsCache = { at: now, stats };
  return stats;
}

async function getCachedSkills(db: D1Database): Promise<SkillRow[]> {
  const now = Date.now();
  if (skillsCache && now - skillsCache.at < CACHE_TTL_MS) return skillsCache.rows;
  const { results } = await db
    .prepare("SELECT slug, source, description, lines, preferred, explicit FROM skills")
    .all<SkillRow>();
  skillsCache = { at: now, rows: results };
  return results;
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

  // Record cloud learning event for later sync back to local PC
  await db
    .prepare("INSERT INTO learning_events (kind, client, project, words, skills, at, pulled) VALUES ('route', ?, ?, ?, ?, ?, 0)")
    .bind(client, String(args.project ?? ""), [...asked].slice(0, 25).join(" "), pickSlugs.join("\n"), Date.now())
    .run();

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

  await db
    .prepare("INSERT INTO learning_events (kind, client, project, words, skills, at, pulled) VALUES ('read', ?, '', '', ?, ?, 0)")
    .bind(client, clean, Date.now())
    .run();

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
      // Zero COUNT(*) table scans: reads 1 cached meta row on cold start, 0 D1 rows when warm.
      const stats = await getCachedStats(env.DB);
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
        const hashRow = await env.DB.prepare("SELECT value FROM meta WHERE key = 'catalog_hash'").first<{ value: string }>().catch(() => null);
        const stats = await getCachedStats(env.DB);
        return Response.json({ catalog_hash: hashRow?.value ?? "", stats });
      }
      if (pathname === "/api/sync/state" && request.method === "POST") {
        const body = (await request.json()) as { catalog_hash?: string; stats?: CachedStats };
        const stmts: D1PreparedStatement[] = [];
        if (typeof body.catalog_hash === "string") {
          stmts.push(
            env.DB.prepare("INSERT INTO meta (key, value) VALUES ('catalog_hash', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
              .bind(body.catalog_hash),
          );
        }
        if (body.stats) {
          stmts.push(
            env.DB.prepare("INSERT INTO meta (key, value) VALUES ('stats', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
              .bind(JSON.stringify(body.stats)),
          );
          statsCache = { at: Date.now(), stats: body.stats };
        }
        if (stmts.length) await env.DB.batch(stmts);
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
        if (typeof body.catalog_hash === "string") {
          stmts.push(
            env.DB.prepare("INSERT INTO meta (key, value) VALUES ('catalog_hash', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
              .bind(body.catalog_hash),
          );
        }
        if (body.stats) {
          stmts.push(
            env.DB.prepare("INSERT INTO meta (key, value) VALUES ('stats', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
              .bind(JSON.stringify(body.stats)),
          );
          statsCache = { at: Date.now(), stats: body.stats };
        }
        if (stmts.length) await env.DB.batch(stmts);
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
          await env.DB.batch(cleanIds.map((id) => env.DB.prepare("UPDATE learning_events SET pulled = 1 WHERE id = ?").bind(id)));
        }
        return Response.json({ ok: true, acked: cleanIds.length });
      }
      return new Response("Not found", { status: 404 });
    }

    // ---- MCP Endpoint (Always-On) ----
    if (pathname !== "/mcp") return new Response("Not found", { status: 404 });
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
        if (!p) {
          const srcs = await env.DB.prepare("SELECT source, COUNT(*) AS n FROM skills GROUP BY source ORDER BY source").all<{ source: string; n: number }>();
          const aasN = await env.DB.prepare("SELECT COUNT(*) AS n FROM aas_skills").first<{ n: number }>();
          const lines = srcs.results.map((r) => `${r.source}: ${r.n} skills`);
          lines.push(`aas: ${aasN?.n ?? 0} long-tail skills (use search_longtail)`);
          return jsonRpc(id, textResult(lines.join("\n")));
        }
        const rows = await env.DB.prepare("SELECT slug FROM skills WHERE source = ? ORDER BY slug LIMIT 200").bind(p).all<{ slug: string }>();
        return jsonRpc(id, textResult(rows.results.length ? rows.results.map((r) => r.slug).join("\n") : `No skills under "${p}".`));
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
        const stats = await getCachedStats(env.DB);
        const pend = await env.DB.prepare("SELECT COUNT(*) AS n FROM learning_events WHERE pulled = 0").first<{ n: number }>();
        return jsonRpc(
          id,
          textResult(
            `Astral Router Cloud:\n- Primary skills: ${stats.skills}\n- AAS long-tail skills: ${stats.aas}\n- Pending cloud learning events: ${pend?.n ?? 0}`,
          ),
        );
      }
      return jsonRpc(id, textResult(`Unknown tool "${name}".`, true));
    }

    return jsonRpcError(id ?? null, -32601, `Method not found: ${String(method ?? "")}`);
  },
};
