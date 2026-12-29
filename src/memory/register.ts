// Unified memory tools: route memory_save and memory_search through astral-cortex
// (with optional ASTRAL_MEMORIA_MCP_URL fallback and fail-safe local fallback if Cortex is disabled).
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import type { Manager } from "../proxy/manager";
import { registerProject } from "./projects";
import { context, KINDS, LIMITS, NOTES_LABEL, remove, save, search } from "./store";

/** For the router, which must keep working: a problem is reported on stderr and gives no profile. */
export function projectProfile(cwd: string) {
  try {
    const project = registerProject(cwd);
    return project && { slug: project.slug, stack: project.stack, preferredPacks: project.preferredPacks };
  } catch (error) {
    console.error(`astral: ${(error as Error).message}`);
    return undefined;
  }
}

const FAIL_CLOSED_ERRORS = new Set(["READING_OFF", "WRITING_OFF", "PERMISSION_DENIED", "INSUFFICIENT_TIER"]);
const cortexActive = (manager?: Manager) => Boolean(manager) && process.env.ASTRAL_CORTEX_DISABLED !== "1";

type ToolCallResult = {
  ok: boolean;
  blocked?: boolean;
  error?: string;
  message?: string;
  parsed?: Record<string, unknown>;
  text?: string;
};

function parseToolText(text: string, isError: boolean): ToolCallResult {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const errCode = typeof parsed.error === "string" ? parsed.error : undefined;
    if (errCode && FAIL_CLOSED_ERRORS.has(errCode)) {
      return {
        ok: false,
        blocked: true,
        error: errCode,
        message: typeof parsed.message === "string" ? parsed.message : `Blocked by Cortex (${errCode})`,
        parsed,
        text,
      };
    }
    return { ok: parsed.ok !== false && !isError, parsed, text };
  } catch {
    return { ok: !isError, text };
  }
}

async function callCortexTool(
  manager: Manager | undefined,
  tool: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (!cortexActive(manager)) return { ok: false };
  try {
    const res = await manager!.use("astral-cortex", (client, options) =>
      client.callTool({ name: tool, arguments: args }, options),
    );
    const text = res.content
      .map((c) => (c.type === "text" ? c.text : ""))
      .filter(Boolean)
      .join("\n");
    if (!text) return { ok: !res.isError };
    return parseToolText(text, Boolean(res.isError));
  } catch (err) {
    console.error(`astral-router: astral-cortex ${tool} unavailable (${(err as Error).message})`);
    return { ok: false };
  }
}

async function callMemoriaFallback(tool: string, args: Record<string, unknown>): Promise<ToolCallResult> {
  const url = process.env.ASTRAL_MEMORIA_MCP_URL;
  if (!url) return { ok: false };
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return { ok: false };
    const body = (await resp.json()) as { result?: { isError?: boolean; content?: Array<{ text?: string }> } };
    const text = body.result?.content?.map((c) => c.text ?? "").filter(Boolean).join("\n");
    if (!text) return { ok: false };
    return parseToolText(text, Boolean(body.result?.isError));
  } catch {
    return { ok: false };
  }
}

/** Scenario B: non-blocking, fail-safe auto-ingest of routed session turns onto Cortex `saved` shelf. */
export function autoIngestRouteTurn(
  manager: Manager | undefined,
  sessionId: string,
  turnIndex: number,
  task: string,
  routeOutput: string,
  projectSlug?: string,
): void {
  if (!manager || process.env.ASTRAL_CORTEX_DISABLED === "1" || process.env.ASTRAL_AUTO_INGEST === "0") return;
  const now = new Date().toISOString();
  void callCortexTool(manager, "cortex_ingest_session", {
    session_id: sessionId,
    source_app: "astral-router",
    ...(projectSlug ? { project_slug: projectSlug } : {}),
    turns: [
      { turn_index: turnIndex * 2, author_role: "self", content: task, occurred_at: now },
      { turn_index: turnIndex * 2 + 1, author_role: "ai", content: routeOutput, occurred_at: now },
    ],
  }).catch(() => undefined);
}

export function registerMemory(server: McpServer, manager?: Manager) {
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });
  const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const cwd = z.string().min(1).max(1000);
  const kind = z.enum(KINDS);
  const slug = z.string().min(1).max(100);

  server.registerTool("project_context", {
    description: "Call at the start of work in a folder: the project's profile and its recent stored notes.",
    inputSchema: z.object({ cwd }),
    annotations: read,
  }, async (args) => {
    if (cortexActive(manager)) {
      const project = registerProject(args.cwd)?.slug;
      const cortex = await callCortexTool(manager, "cortex_search", {
        query: project ?? "project",
        ...(project ? { project_slug: project } : {}),
        shelf: "kept",
        limit: 5,
      });
      if (cortex.blocked) {
        return { content: [{ type: "text" as const, text: `Cortex denied read (${cortex.error}): ${cortex.message}` }], isError: true };
      }
      if (cortex.ok && cortex.parsed?.data) {
        const hits = ((cortex.parsed.data as { hits?: Array<{ engram_id: string; shelf: string; title: string }> }).hits ?? []);
        if (!hits.length) return reply(`No Astral Cortex notes for ${project ?? "global"}.`);
        return reply(`Astral Cortex (${project ?? "global"}): ${hits.map((h) => `[${h.shelf}] ${h.title}`).join("; ")}`);
      }
      if (cortex.ok && cortex.text) return reply(cortex.text);
      return {
        content: [{ type: "text" as const, text: "Cortex unavailable: refused split read from legacy memory.db (fail-closed)." }],
        isError: true,
      };
    }
    return reply(context(args.cwd) || "No project detected for this folder, and no stored notes.");
  });

  server.registerTool("memory_save", {
    description: "Save a durable note or research item to Astral Cortex (kept shelf). Falls back gracefully if Cortex is disabled. Never include secrets.",
    inputSchema: z.object({
      scope: z.enum(["global", "project"]),
      cwd: cwd.optional(),
      project_slug: slug.optional(),
      kind,
      title: z.string().min(1).max(LIMITS.title),
      content: z.string().min(1).max(LIMITS.content),
      tags: z.array(z.string().max(LIMITS.tag)).max(LIMITS.tags).optional(),
    }),
    annotations: write,
  }, async (args) => {
    const project = args.project_slug ?? (args.cwd ? registerProject(args.cwd)?.slug : undefined);
    const idempKey = createHash("sha256")
      .update(`${args.scope}:${project ?? "global"}:${args.kind}:${args.title}:${args.content}`)
      .digest("hex")
      .slice(0, 24);

    const saveArgs = {
      user_prompt: `[${args.kind}] ${args.title}`,
      title: args.title,
      research_body: args.content,
      sources: [],
      ...(project ? { project_slug: project } : {}),
      tags: [...(args.tags ?? []), args.kind, args.scope],
      source_app: "astral-router",
      idempotency_key: `memsave_${idempKey}`,
    };
    const cortex = await callCortexTool(manager, "cortex_save_research", saveArgs);
    if (cortex.blocked) {
      return { content: [{ type: "text" as const, text: `Cortex denied write (${cortex.error}): ${cortex.message}` }], isError: true };
    }
    if (cortex.ok && cortex.parsed?.data) {
      const d = cortex.parsed.data as { self_engram_id?: string; ai_engram_id?: string; deduplicated?: boolean };
      return reply(
        `Saved to Astral Cortex (kept shelf${d.deduplicated ? ", deduplicated" : ""}): self=${d.self_engram_id} ai=${d.ai_engram_id} (${project ? `project ${project}` : "global"}).`,
      );
    }
    if (cortex.ok && cortex.text) return reply(cortex.text);

    const remote = await callMemoriaFallback("cortex_save_research", saveArgs);
    if (remote.blocked) {
      return { content: [{ type: "text" as const, text: `Cortex denied write (${remote.error}): ${remote.message}` }], isError: true };
    }
    if (remote.ok && remote.text) return reply(remote.text);

    // Prevent split memory.db when Cortex manager is active: fail closed instead of diverging writes.
    if (cortexActive(manager)) {
      return {
        content: [{ type: "text" as const, text: "Cortex unavailable: refused split write to legacy memory.db (fail-closed)." }],
        isError: true,
      };
    }

    // Legacy local fallback only when running standalone without Cortex manager (e.g. unit tests)
    const saved = save({ ...args, source: "mcp" });
    return reply(`Saved memory #${saved.id} (${saved.project_slug ? `project ${saved.project_slug}` : "global"}).`);
  });

  server.registerTool("memory_search", {
    description: "Search Astral Cortex memory across kept and saved shelves (zero-AI FTS5 BM25). Falls back gracefully if Cortex is unavailable.",
    inputSchema: z.object({
      query: z.string().min(1).max(1000),
      cwd: cwd.optional(),
      project_slug: slug.optional(),
      kind: kind.optional(),
      shelf: z.enum(["kept", "saved", "all"]).optional(),
      limit: z.number().int().min(1).max(20).default(5),
    }),
    annotations: read,
  }, async (args) => {
    const project = args.project_slug ?? (args.cwd ? registerProject(args.cwd)?.slug : undefined);
    const searchArgs = {
      query: args.query,
      ...(project ? { project_slug: project } : {}),
      ...(args.kind ? { tag: args.kind } : {}),
      shelf: args.shelf ?? "all",
      limit: args.limit,
    };
    const cortex = await callCortexTool(manager, "cortex_search", searchArgs);
    if (cortex.blocked) {
      return { content: [{ type: "text" as const, text: `Cortex denied read (${cortex.error}): ${cortex.message}` }], isError: true };
    }
    if (cortex.ok && cortex.parsed?.data) {
      const data = cortex.parsed.data as { hits?: Array<{ engram_id: string; shelf: string; author_role: string; title: string; snippet: string; created_at: string }> };
      const hits = data.hits ?? [];
      if (!hits.length) return reply("No matching memories in Astral Cortex.");
      const lines = hits.map(
        (h) => `${h.engram_id} [${h.shelf}/${h.author_role}] ${h.title} (${h.created_at.slice(0, 10)})\n${h.snippet}`,
      );
      return reply(`Astral Cortex memories:\n\n${lines.join("\n\n")}`);
    }
    if (cortex.ok && cortex.text) return reply(cortex.text);

    const remote = await callMemoriaFallback("cortex_search", searchArgs);
    if (remote.blocked) {
      return { content: [{ type: "text" as const, text: `Cortex denied read (${remote.error}): ${remote.message}` }], isError: true };
    }
    if (remote.ok && remote.text) return reply(remote.text);

    // Prevent split memory.db reads when Cortex manager is active
    if (cortexActive(manager)) {
      return {
        content: [{ type: "text" as const, text: "Cortex unavailable: refused split read from legacy memory.db (fail-closed)." }],
        isError: true,
      };
    }

    // Legacy local fallback only when running standalone without Cortex manager
    const found = search(args.query, { slug: project, kind: args.kind, limit: args.limit });
    if (!found.length) return reply("No stored notes match.");
    const notes = found.map((m) =>
      `#${m.id} [${m.scope} ${m.kind}] ${m.title} (updated ${new Date(m.updated_at).toISOString().slice(0, 10)})\n` +
      `${m.content}${m.tags ? `\ntags: ${m.tags}` : ""}`);
    return reply(`${NOTES_LABEL}:\n\n${notes.join("\n\n")}`);
  });

  server.registerTool("memory_delete", {
    description: "Permanently delete one legacy local note by its id.",
    inputSchema: z.object({ id: z.number().int().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id }) => {
    if (cortexActive(manager)) {
      return {
        content: [{ type: "text" as const, text: "Cortex active: refused deletion from legacy memory.db (fail-closed)." }],
        isError: true,
      };
    }
    const gone = remove(id);
    if (!gone) return reply(`No memory #${id}.`);
    return reply(`Deleted memory #${id} "${gone.title}" (${gone.project_slug ? `project ${gone.project_slug}` : "global"}).`);
  });
}
