// astral-router: read-only catalog of agent skills over stdio, or bearer/OAuth-authenticated HTTP with --http.
// stdout belongs to the protocol: log with console.error only.
import { appendFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import {
  createMcpHandler, isLegacyRequest, McpServer, ResourceTemplate, WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
// First: it reads .env (HTTP only) before the catalog looks at the environment.
import { servers } from "./src/packs";
import { autoIngestRouteTurn, projectProfile, registerMemory } from "./src/memory/register";
import { agentInbox, agentPost, agentReply } from "./src/bus";
import { verifyMath } from "./src/math/verifyMath";
import { localRoute, noteRead, noteSearch, recordOutcome, remoteRead, remoteRoute, remoteSearch, remoteStats, statsText } from "./src/learn";
import { registerProxy } from "./src/proxy/register";
import {
  aas, fsList, lookupRef, missing, readRef, readSkill, refresh, refs, searchLongtail, skills, sources, warnings,
} from "./src/catalog";
import { routeText } from "./src/router";
import { createOAuth } from "./oauth";
import { webhook } from "./webhook";

export { aas, fsList, lookupRef, missing, readSkill, refs, searchLongtail, skills } from "./src/catalog";
export { route } from "./src/router";

const HERE = import.meta.dir;
const HTTP = import.meta.main && process.argv.includes("--http");

// ---- MCP server ----
const INSTRUCTIONS =
  "MANDATORY SKILL EXECUTION PROTOCOL (Astral Router — Fixed 5-Tier Hierarchy & Zero-Empty-Route Law): " +
  "Call route_task FIRST on EVERY user turn (never skip, never emit `skills: none`). " +
  "Tier 1 mandatory coding/writer skills (improve-codebase-architecture, software-architecture, grug-brain-skill, contrarian, subagent-driven-development) " +
  "always activate on coding/architecture/debugging/testing/refactor/writer/orchestration prompts and are never suppressed; " +
  "Tier 2 guarantees category-mandatory floor skills (including general floor) so every turn receives >= 1 real indexed skill; " +
  "Tiers 3-5 add differentiated task specialists, synergy companions, and AAS long-tail fallback. " +
  "route_task auto-loads the primary skill inline and lists required companions. You MUST follow the auto-loaded skill, " +
  "invoke read_skill for every required companion before editing code or answering, and report loaded skills in your status line. " +
  "When finalizing a plan, decision, or artifact in a web/desktop chat, call memory_checkpoint to save a compact summary onto shelf: 'saved'.";

/** client: who signed in, for a remote one. What it opens is learned from under that name only. */
export function createServer({ local, client = "remote" }: { local: boolean; client?: string }) {
  const server = new McpServer({ name: "astral-router", title: "Astral Router", version: "2.0.0" }, { instructions: INSTRUCTIONS });
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

  // Owner-authenticated unlock: local stdio always enabled; remote HTTP enabled when ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE=1
  // (oauth.guard() remains strictly mandatory on HTTP /mcp so unauthenticated callers always receive 401).
  const allowAuthed = local || process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE === "1";
  const proxyManager = allowAuthed ? registerProxy(server, servers) : undefined;
  const routerSessionId = `router_${Date.now()}`;
  let routeTurnCounter = 0;

  const names = z.array(z.string().min(1).max(50)).max(20).optional();
  // Only local clients may name a folder. A remote one can name a project this PC already knows, and nothing else.
  const asked = z.object({
    task: z.string().min(1).max(4000),
    limit: z.number().int().min(1).max(10).optional(),
    stack: names,
    boost: names,
    force_full: z.boolean().optional(),
  });
  server.registerTool("route_task", {
    description: "MANDATORY FIRST STEP on EVERY user turn (Zero-Empty-Route Law — never skip, never emit skills: none): matches the best non-competing skills (curated packs + automatic AAS long-tail fallback) and MCP routes, " +
      "AUTOMATICALLY LOADS the primary skill's instructions inline on standard/full turns, and directs you to call read_skill for companion skills. " +
      "stack: technologies in use. boost: packs to favour. force_full: set true to force full 5-tier mandatory routing." +
      (local ? " cwd: the project folder, so its stack and what was useful there count."
        : " project: the name of the user's project this is for, when they said one, so what was useful there counts."),
    inputSchema: local ? asked.extend({ cwd: z.string().min(1).max(1000).optional() })
      : asked.extend({ project: z.string().min(1).max(100).optional() }),
    annotations,
  }, async ({ task, force_full, ...options }: z.infer<typeof asked> & { cwd?: string; project?: string }) => {
    const routeOpts = force_full ? { ...options, forceFull: true } : options;
    const output = local ? localRoute(task, routeOpts) : remoteRoute(task, routeOpts, client);
    const slug = local && options.cwd ? projectProfile(options.cwd)?.slug : undefined;
    autoIngestRouteTurn(proxyManager, routerSessionId, routeTurnCounter++, task, output, slug);
    return reply(output);
  });

  server.registerTool("fs_list", {
    description: "Browse the catalog: no path for sources and main skills; a source (all its skills), 'principles', a skill, or a folder in a skill.",
    inputSchema: z.object({ path: z.string().max(500).optional() }),
    annotations,
  }, async ({ path }) => reply(fsList(path)));

  server.registerTool("read_skill", {
    description: "Read a skill file. path: <slug> (its SKILL.md), <pack>/<name>, principles/<name>, aas/<id>, or any of these plus /<file>. Optional 1-based line range.",
    inputSchema: z.object({
      path: z.string().min(1).max(500),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    }),
    annotations,
  }, async ({ path, startLine, endLine }) => {
    const text = readSkill(path, startLine, endLine);
    if (local) noteRead(path);
    else remoteRead(path, client);
    return reply(text);
  });

  server.registerTool("lookup_ref", {
    description: "Search free programming books, courses, cheatsheets, tutorials and playgrounds. All words must match a line or its headings.",
    inputSchema: z.object({ query: z.string().min(1).max(200), maxHits: z.number().int().min(1).max(50).default(10) }),
    annotations,
  }, async ({ query, maxHits }) => reply(lookupRef(query, maxHits)));

  server.registerTool("search_longtail", {
    description: "Search the long-tail AAS catalog. Only when route_task has no direct match for a niche framework, tool or domain. Open a result with read_skill aas/<id>.",
    inputSchema: z.object({ query: z.string().min(1).max(200), limit: z.number().int().min(1).max(15).default(5) }),
    annotations,
  }, async ({ query, limit }) => {
    if (local) noteSearch(query);
    else remoteSearch(query, client);
    return reply(searchLongtail(query, limit));
  });

  const markdown = "text/markdown";
  server.registerResource(
    "skill",
    new ResourceTemplate("skill://{+uriPath}", {
      list: async () => {
        refresh();
        return {
          resources: [...skills.values()].map((s) => ({
            uri: `skill://${s.slug}/SKILL.md`, name: s.slug, description: s.description, mimeType: markdown,
          })),
        };
      },
    }),
    { description: "A skill file", mimeType: markdown },
    async (uri, { uriPath }) => ({
      contents: [{ uri: uri.href, mimeType: markdown, text: readSkill(decodeURIComponent(String(uriPath))) }],
    }),
  );
  server.registerResource(
    "ref",
    new ResourceTemplate("ref://{id}", {
      list: async () => ({
        resources: [...refs.keys()].map((id) => ({ uri: `ref://${id}`, name: id, mimeType: markdown })),
      }),
    }),
    { description: "A learning reference list", mimeType: markdown },
    async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: markdown, text: readRef(String(id)) }] }),
  );
  server.registerTool("routing_stats", {
    description: "What skill routing has learned across your devices: top skills per project/category, learned and uncovered topics, event counts.",
    inputSchema: local ? z.object({ cwd: z.string().min(1).max(1000).optional() }) : z.object({}),
    annotations,
  }, async (args: { cwd?: string }) => reply(local ? statsText(args.cwd) : remoteStats(client)));
  // ======== DETERMINISTIC MATH & EQUATION CHECKER (zero-LLM, zero-eval, always available) ========
  server.registerTool("verify_math", {
    description: "Zero-LLM, zero-eval() sandboxed deterministic math, multi-step formula verifier, and SI/US engineering unit converter.",
    inputSchema: z.object({
      expression: z.string().max(1024).optional(),
      variables: z.record(z.string(), z.number()).optional(),
      expected: z.number().optional(),
      tolerance: z.number().min(0).optional(),
      steps: z.array(z.object({
        label: z.string().min(1).max(120),
        expr: z.string().min(1).max(1024),
        claimed: z.number().optional(),
      })).max(30).optional(),
      convert: z.object({
        value: z.number(),
        from: z.string().min(1).max(16),
        to: z.string().min(1).max(16),
      }).optional(),
    }),
    annotations,
  }, async (args) => {
    const res = verifyMath(args);
    return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }], isError: !res.ok };
  });

  // ======== INTER-AGENT BUS, UNIFIED MEMORY & MCPFS RESOURCES (local or owner-authed remote) ========
  if (allowAuthed) {
    registerMemory(server, proxyManager);

    const writeAnn = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
    server.registerTool("agent_post", {
      description: "Post a structured task, question, handoff, or review request to the shared Inter-Agent Bus (to: 'any' or specific agent).",
      inputSchema: z.object({
        from: z.string().min(1).max(64),
        to: z.string().min(1).max(64),
        project_slug: z.string().max(64).optional(),
        intent: z.string().min(1).max(120),
        payload: z.unknown(),
        ttl_hours: z.number().positive().max(720).optional(),
      }),
      annotations: writeAnn,
    }, async (args) => reply(JSON.stringify(agentPost(args), null, 2)));

    server.registerTool("agent_inbox", {
      description: "Fetch compact unread/open messages (<= 2 KB) from the shared Inter-Agent Bus.",
      inputSchema: z.object({
        agent_id: z.string().min(1).max(64),
        project_slug: z.string().max(64).optional(),
        status: z.enum(["open", "closed", "all"]).optional(),
        limit: z.number().int().min(1).max(30).optional(),
      }),
      annotations,
    }, async (args) => reply(JSON.stringify(agentInbox(args), null, 2)));

    server.registerTool("agent_reply", {
      description: "Reply to or close a message on the Inter-Agent Bus and optionally append a compact summary to Cortex shelf='saved'.",
      inputSchema: z.object({
        message_id: z.string().min(1).max(120),
        from: z.string().min(1).max(64),
        status: z.enum(["closed", "replied", "open"]).optional(),
        result: z.unknown(),
        save_to_cortex: z.boolean().optional(),
      }),
      annotations: writeAnn,
    }, async (args) => {
      const res = agentReply(args);
      if (res.ok && args.save_to_cortex !== false && proxyManager && process.env.ASTRAL_CORTEX_DISABLED !== "1" && process.env.ASTRAL_CORTEX_SKIP_INGEST !== "1") {
        void proxyManager.use("astral-cortex", (c, opts) =>
          c.callTool({
            name: "cortex_ingest_session",
            arguments: {
              session_id: `bus:${args.message_id}`,
              source_app: "astral-bus",
              ...(res.project_slug ? { project_slug: res.project_slug } : {}),
              turns: [{
                turn_index: 0,
                author_role: "ai",
                content: `[Bus Reply ${args.message_id} by ${args.from}] (${res.intent ?? "reply"}): ${JSON.stringify(args.result).slice(0, 600)}`,
                occurred_at: new Date().toISOString(),
              }],
            },
          }, opts),
        ).catch(() => undefined);
      }
      if (res.ok && res.intent) recordOutcome(res.intent, res.project_slug ? { slug: res.project_slug, stack: [] } : undefined, args.status !== "open", "bus");
      return { content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }], isError: !res.ok };
    });

    // Forward Cortex MCPFS virtual resources through astral-router when Cortex is active
    const readCortexResource = async (uri: string) => {
      if (!proxyManager) throw new Error("Cortex proxy unavailable");
      const out = await proxyManager.use("astral-cortex", (c, opts) => c.readResource({ uri }, opts));
      return {
        contents: out.contents.map((item) => ({
          uri: item.uri,
          mimeType: item.mimeType ?? "application/json",
          text: "text" in item && typeof item.text === "string" ? item.text : "",
        })),
      };
    };
    for (const [rName, rUri, rMime] of [
      ["cortex-projects", "cortex://projects", "application/json"],
      ["cortex-digests-summary", "cortex://digests/summary", "text/markdown"],
      ["cortex-bus-inbox", "cortex://bus/inbox", "application/json"],
    ] as const) {
      server.registerResource(rName, rUri, { description: `Cortex MCPFS resource ${rUri}`, mimeType: rMime }, async () => readCortexResource(rUri));
    }
    server.registerResource(
      "cortex-project-handoff",
      new ResourceTemplate("cortex://project/{slug}/handoff", { list: undefined }),
      { description: "Compact <1.5KB project handoff + lock status", mimeType: "text/markdown" },
      async (uri, { slug }) => readCortexResource(`cortex://project/${encodeURIComponent(String(slug))}/handoff`),
    );
    server.registerResource(
      "cortex-project-artifacts",
      new ResourceTemplate("cortex://project/{slug}/artifacts", { list: undefined }),
      { description: "Indexed <1KB artifact pointers for a project", mimeType: "application/json" },
      async (uri, { slug }) => readCortexResource(`cortex://project/${encodeURIComponent(String(slug))}/artifacts`),
    );
  }
  // ====================================================================================
  return server;
}

// ---- transports ----
async function serveHttp() {
  const token = process.env.ASTRAL_ROUTER_TOKEN ?? "";
  if (token.length < 32) {
    console.error("astral-router: ASTRAL_ROUTER_TOKEN is missing or shorter than 32 characters; not starting HTTP.");
    process.exit(1);
  }
  const port = Number(process.env.ASTRAL_ROUTER_PORT ?? 8787);
  const clientId = process.env.ASTRAL_ROUTER_GITHUB_CLIENT_ID ?? "";
  const userId = process.env.ASTRAL_ROUTER_GITHUB_USER_ID ?? "";
  if ((clientId || userId) && !(/^[A-Za-z0-9._-]{10,60}$/.test(clientId) && /^[1-9]\d{0,14}$/.test(userId))) {
    console.error("astral-router: GitHub sign-in needs both ASTRAL_ROUTER_GITHUB_CLIENT_ID (the OAuth app's client ID) and " +
      "ASTRAL_ROUTER_GITHUB_USER_ID (your numeric GitHub user ID), or neither; not starting HTTP.");
    process.exit(1);
  }
  const github = clientId ? { clientId, userId: Number(userId) } : undefined;
  const oauth = createOAuth({ token, port, publicHost: process.env.ASTRAL_ROUTER_PUBLIC_HOST, github });
  const hookSecret = process.env.ASTRAL_ROUTER_WEBHOOK_SECRET ?? "";
  const maxRequestBodySize = 1024 * 1024;
  const fail = (reason: string) => {
    console.error(`astral-router: cannot listen on 127.0.0.1:${port}: ${reason}`);
    process.exit(1);
  };
  // Windows lets Bun bind a port another process is already serving, so ask first.
  const taken = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port })
      .once("connect", () => { socket.destroy(); resolve(true); })
      .once("error", () => resolve(false));
  });
  if (taken) fail("the port is already in use");
  // Quick tunnels do not carry event streams, so both protocol eras answer with plain JSON.
  // The SDK's built-in 2025-era fallback always streams, hence the separate branch below.
  const remote = (client?: string) => createServer({ local: false, client });
  const modern = createMcpHandler(({ authInfo }) => remote(authInfo?.clientId), { legacy: "reject", responseMode: "json", maxRequestBodySize });

  async function mcp(request: Request) {
    const denied = oauth.guard(request);
    if (denied) return denied;
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    const client = oauth.client(request);
    if (!(await isLegacyRequest(request, undefined, { maxRequestBodySize }))) {
      return modern.fetch(request, { authInfo: { token: "", clientId: client, scopes: [] } });
    }
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = remote(client);
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      void server.close().catch(() => undefined);
    }
  }

  try {
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize,
      idleTimeout: 120, // must exceed open MCP heartbeats and slow proxied tool calls
      development: false,
      async fetch(request) {
        const started = Date.now();
        const { pathname } = new URL(request.url);
        try {
          if (pathname === "/health") return Response.json({ status: "ok", name: "astral-router" });
          if (pathname === "/mcp") return await mcp(request);
          if (pathname === "/github-webhook" && hookSecret.length >= 32) {
            return await webhook(request, hookSecret, () => writeFileSync(join(HERE, "update.request"), ""));
          }
          return (await oauth.handle(request)) ?? new Response("Not found", { status: 404 });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          appendFileSync(join(HERE, "http.log"), `${new Date().toISOString()} ${request.method} ${pathname} THROW ${Date.now() - started}ms ${msg}\n`);
          return new Response("Internal error", { status: 500 });
        }
      },
      error(err) {
        appendFileSync(join(HERE, "http.log"), `${new Date().toISOString()} SERVER_ERROR ${err?.message ?? String(err)}\n`);
        return new Response("Internal error", { status: 500 });
      },
    });
  } catch (error) {
    fail((error as { code?: string }).code === "EADDRINUSE" ? "the port is already in use" : String(error));
  }
  console.error(`astral-router: listening on http://127.0.0.1:${port}/mcp`);
}

if (import.meta.main) {
  for (const w of warnings) console.error(`astral-router: warning: ${w}`);
  const counts = sources.map((src) => `${src} ${[...skills.values()].filter((s) => s.source === src).length}`);
  console.error(`astral-router: ${skills.size} skills (${counts.join(", ")}), ${refs.size} refs, ${aas.size} aas indexed; missing: ${missing.join(", ") || "none"}`);
  if (HTTP) await serveHttp();
  else serveStdio(() => createServer({ local: true }));
}
