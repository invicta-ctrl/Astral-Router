// Three tools in front of every child server. For local stdio clients only: call_bundled_tool drives
// programs on this PC, so it must never be registered on the internet-facing HTTP server.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
import { createManager, type Manager, type ServerDef } from "./manager";

export type ManifestTool = {
  name: string; description: string; inputSchema: unknown; annotations?: Record<string, unknown>;
};
export type Manifest = Record<string, { server: string; version: string; tools: ManifestTool[] }>;
export const MANIFEST = join(import.meta.dir, "..", "..", "tool-manifest.json");

const manifestCache = new Map<string, { mtimeMs: number; size: number; data: Manifest }>();

/** Cached in memory by file mtime+size so unchanged reads do zero JSON.parse while re-syncs reload immediately. */
export function readManifest(file = MANIFEST): Manifest {
  try {
    const st = statSync(file);
    const cached = manifestCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data;
    }
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Manifest;
    manifestCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
    return parsed;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      manifestCache.delete(file);
      return {};
    }
    throw new Error(`Cannot read ${file}; run: bun scripts/sync-tools.ts`);
  }
}

// one manager per definitions object: a server factory may run more than once per process
const managers = new WeakMap<object, Manager>();

export function registerProxy(server: McpServer, defs: Record<string, ServerDef>, manifestFile = MANIFEST) {
  const manager = managers.get(defs) ?? createManager(defs);
  managers.set(defs, manager);
  const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });
  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  function toolsOf(name: string) {
    const manifest = readManifest(manifestFile);
    return Object.hasOwn(manifest, name) ? manifest[name]!.tools : undefined;
  }

  server.registerTool("list_bundled_tools", {
    description: "List the tools of the bundled servers without starting any. No arguments: servers and tool names. " +
      "query searches names and descriptions. server plus an exact tool name as query gives its input schema.",
    inputSchema: z.object({ server: z.string().max(100).optional(), query: z.string().max(200).optional() }),
    annotations: readOnly,
  }, async ({ server: only, query }) => {
    if (only !== undefined && !Object.hasOwn(defs, only)) {
      return reply(`Unknown server "${only}". Known: ${Object.keys(defs).join(", ") || "(none)"}`, true);
    }
    const names = only === undefined ? Object.keys(defs) : [only];
    const exact = only !== undefined && toolsOf(only)?.find((t) => t.name === query);
    if (exact) return reply(JSON.stringify(exact));
    const out: string[] = [];
    for (const name of names) {
      const tools = toolsOf(name);
      const synced = tools ? "" : `(not synced: bun scripts/sync-tools.ts ${name})`;
      if (!query) out.push(`${name} — ${defs[name]!.description}\n  ${synced || tools!.map((t) => t.name).join(", ")}`);
      else {
        const wanted = query.toLowerCase();
        for (const t of tools ?? []) {
          if (`${t.name} ${t.description}`.toLowerCase().includes(wanted)) out.push(`${name}/${t.name} — ${t.description}`);
        }
      }
    }
    return reply(out.join("\n") || "No bundled tool matches.");
  });

  server.registerTool("call_bundled_tool", {
    description: "Call one tool of a bundled server, starting the server if needed. " +
      "Get the tool's input schema from list_bundled_tools first.",
    inputSchema: z.object({
      server: z.string().max(100),
      tool: z.string().max(200),
      args: z.record(z.string(), z.unknown()).default({}),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }, async ({ server: name, tool, args }) => {
    if (!Object.hasOwn(defs, name) || !toolsOf(name)?.some((t) => t.name === tool)) {
      return reply(`Unknown tool "${name}/${tool}". Use list_bundled_tools.`, true);
    }
    try {
      const result = await manager.use(name, (client, options) => client.callTool({ name: tool, arguments: args }, options));
      const content = result.content.length || result.structuredContent === undefined
        ? result.content
        : [{ type: "text" as const, text: JSON.stringify(result.structuredContent) }];
      return { content, isError: result.isError ?? false } as CallToolResult;
    } catch (error) {
      return reply((error as Error).message, true);
    }
  });

  server.registerTool("pack_status", {
    description: "Show which bundled servers are running, how long they have been idle and their last error.",
    inputSchema: z.object({}),
    annotations: readOnly,
  }, async () => reply(
    manager.status().map((s) => [
      s.running
        ? `${s.name}: running, pid ${s.pid}, ${s.busy ? `${s.busy} call(s) in progress` : `idle ${s.idleSeconds}s`}`
        : `${s.name}: stopped`,
      ...(s.lastError ? [`  last error: ${s.lastError}`] : []),
    ].join("\n")).join("\n") || "No bundled servers are defined.",
  ));

  return manager;
}
