// packs.json: the skill stacks to load and the child MCP servers. A bad entry is skipped with a warning.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import * as z from "zod";

export const REPO = join(import.meta.dir, "..");
export const PACKS_FILE = join(REPO, "packs.json");

// Bun only auto-loads .env from the working directory. Real environment variables win. Only the HTTP server reads
// it, and it happens here because imported modules run before server.ts's own body.
if (process.argv.includes("--http") && resolve(Bun.main) === join(REPO, "server.ts") && existsSync(join(REPO, ".env"))) {
  for (const line of readFileSync(join(REPO, ".env"), "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) process.env[m[1]!] ||= m[2]!;
  }
}

/** Folder holding the skill stacks and custom/. */
export const PACKS_ROOT = resolve(process.env.ASTRAL_PACKS || REPO);

const strings = z.array(z.string().min(1)).default([]);
const inside = z.string().min(1).refine((p) => !isAbsolute(p) && !p.split(/[\\/]/).includes(".."), "must be a relative path without ..");
const map = z.record(z.string(), z.string().min(1)).default({});

const Pack = z.strictObject({
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/i).refine((n) => !["custom", "aas", "principles"].includes(n.toLowerCase()), "reserved name"),
  folder: z.string().regex(/^[^\\/]+$/, "a folder name, not a path").refine((f) => !/^\.+$/.test(f), "a folder name"),
  roots: z.array(inside).min(1),
  preferred: z.array(inside).default([]),
  alias: z.record(inside, inside).default({}),
  exclude: strings,
  groups: map,
  files: z.array(inside).default([]),
  explicitOnly: strings,
});
export type Pack = z.infer<typeof Pack>;

const ServerEntry = z.looseObject({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  description: z.string().default(""),
  env: z.record(z.string(), z.string()).optional(),
  idleMinutes: z.number().positive().optional(),
});
export type ServerConfig = z.infer<typeof ServerEntry>;

export function loadPacks(file = PACKS_FILE) {
  const packs: Pack[] = [];
  const servers: Record<string, ServerConfig> = {};
  const errors: string[] = [];
  const bad = (what: string, why: string) => {
    errors.push(`${what}: ${why}`);
    console.error(`astral-router: warning: packs.json ${what} skipped: ${why}`);
  };
  const why = (e: z.ZodError) => e.issues.map((i) => `${i.path.join(".") || "entry"} ${i.message}`).join("; ");
  let data: { packs?: unknown; servers?: unknown } = {};
  try {
    data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) ?? {};
  } catch (error) {
    bad("file", (error as Error).message);
  }
  for (const [i, entry] of (Array.isArray(data.packs) ? data.packs : []).entries()) {
    const parsed = Pack.safeParse(entry);
    const label = `pack ${(entry as { name?: unknown } | null)?.name ?? `#${i + 1}`}`;
    if (!parsed.success) bad(label, why(parsed.error));
    else if (packs.some((p) => p.name.toLowerCase() === parsed.data.name.toLowerCase())) bad(label, "duplicate name");
    else packs.push(parsed.data);
  }
  for (const [name, entry] of Object.entries(data.servers ?? {})) {
    const parsed = ServerEntry.safeParse(entry);
    if (parsed.success) {
      const astralRoot = (process.env.ASTRAL_ROOT || resolve(REPO, "..")).replace(/\\/g, "/");
      const projectsRoot = (process.env.ASTRAL_PROJECTS_ROOT || resolve(REPO, "..", "..")).replace(/\\/g, "/");
      const bridgeDir = (process.env.ASTRAL_BRIDGE_DIR || `${astralRoot}/bridge`).replace(/\\/g, "/");
      const expandedArgs: string[] = [];
      for (const arg of parsed.data.args) {
        if (arg === "${ASTRAL_EXTRA_ALLOW_ROOTS}") {
          const extras = (process.env.ASTRAL_EXTRA_ALLOW_ROOTS || "")
            .split(";")
            .map((s) => s.trim())
            .filter(Boolean);
          for (const extra of extras) {
            expandedArgs.push("--allow-root", extra);
          }
        } else {
          expandedArgs.push(
            arg
              .replace(/\$\{ASTRAL_BRIDGE_DIR\}/g, bridgeDir)
              .replace(/\$\{ASTRAL_ROOT\}/g, astralRoot)
              .replace(/\$\{ASTRAL_PROJECTS_ROOT\}/g, projectsRoot),
          );
        }
      }
      servers[name] = { ...parsed.data, args: expandedArgs };
    } else bad(`server ${name}`, why(parsed.error));
  }
  return { packs, servers, errors };
}

export const { packs, servers, errors: packErrors } = loadPacks();
