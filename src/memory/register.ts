// Memory tools. For local stdio clients only: they read folders and private notes on this PC.
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";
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

export function registerMemory(server: McpServer) {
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
  }, async (args) => reply(context(args.cwd) || "No project detected for this folder, and no stored notes."));

  server.registerTool("memory_save", {
    description: "Keep a short note for later sessions. Saving the same scope, project, kind and title updates it. Never include secrets. Project scope needs cwd or project_slug.",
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
    const saved = save({ ...args, source: "mcp" });
    return reply(`Saved memory #${saved.id} (${saved.project_slug ? `project ${saved.project_slug}` : "global"}).`);
  });

  server.registerTool("memory_search", {
    description: "Search stored notes. Global notes are always searched; a project's notes only with its cwd or project_slug.",
    inputSchema: z.object({
      query: z.string().min(1).max(1000),
      cwd: cwd.optional(),
      project_slug: slug.optional(),
      kind: kind.optional(),
      limit: z.number().int().min(1).max(20).default(5),
    }),
    annotations: read,
  }, async (args) => {
    const project = args.project_slug ?? (args.cwd ? registerProject(args.cwd)?.slug : undefined);
    const found = search(args.query, { slug: project, kind: args.kind, limit: args.limit });
    if (!found.length) return reply("No stored notes match.");
    const notes = found.map((m) =>
      `#${m.id} [${m.scope} ${m.kind}] ${m.title} (updated ${new Date(m.updated_at).toISOString().slice(0, 10)})\n` +
      `${m.content}${m.tags ? `\ntags: ${m.tags}` : ""}`);
    return reply(`${NOTES_LABEL}:\n\n${notes.join("\n\n")}`);
  });

  server.registerTool("memory_delete", {
    description: "Permanently delete one stored note by its id.",
    inputSchema: z.object({ id: z.number().int().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  }, async ({ id }) => {
    const gone = remove(id);
    if (!gone) return reply(`No memory #${id}.`);
    return reply(`Deleted memory #${id} "${gone.title}" (${gone.project_slug ? `project ${gone.project_slug}` : "global"}).`);
  });
}
