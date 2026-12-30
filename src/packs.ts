// packs.json: the skill stacks to load and the child MCP servers. A bad entry is skipped with a warning.
// Zero-dependency strict validation keeps cli.ts cold-start latency well below 80ms.
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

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

export type Pack = {
  name: string;
  folder: string;
  roots: string[];
  preferred: string[];
  alias: Record<string, string>;
  exclude: string[];
  groups: Record<string, string>;
  files: string[];
  explicitOnly: string[];
  recursive: boolean;
  github?: string;
  stars?: number;
  categories: string[];
  fileAliases: Record<string, string>;
};

export type ServerConfig = {
  command: string;
  args: string[];
  description: string;
  env?: Record<string, string>;
  idleMinutes?: number;
  [extra: string]: unknown;
};

const PACK_KEYS = new Set([
  "name", "folder", "roots", "preferred", "alias", "exclude", "groups", "files",
  "explicitOnly", "recursive", "github", "stars", "categories", "fileAliases",
]);
const RESERVED_NAMES = new Set(["custom", "aas", "principles"]);
const ENV_SEGMENT = /^\.env/i;

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isInside = (v: unknown): v is string => {
  if (!isNonEmptyStr(v)) return false;
  if (isAbsolute(v) || /^[A-Za-z]:/.test(v) || /[\0\\]/.test(v)) return false;
  return !v.split("/").some((p) => p === ".." || (p !== "." && /[ .]$/.test(p)) || ENV_SEGMENT.test(p));
};

function parseStringArray(v: unknown, field: string, insideOnly: boolean, minLen = 0): { ok: true; value: string[] } | { ok: false; err: string } {
  if (v === undefined && minLen === 0) return { ok: true, value: [] };
  if (!Array.isArray(v)) return { ok: false, err: `${field} must be an array` };
  if (v.length < minLen) return { ok: false, err: `${field} must have at least ${minLen} entry` };
  for (let i = 0; i < v.length; i++) {
    const item = v[i];
    if (insideOnly ? !isInside(item) : !isNonEmptyStr(item)) {
      return { ok: false, err: `${field}.${i} ${insideOnly ? "must be a relative path without .." : "must be a non-empty string"}` };
    }
  }
  return { ok: true, value: v as string[] };
}

function parseRecord(v: unknown, field: string, insideKeys: boolean, insideVals: boolean): { ok: true; value: Record<string, string> } | { ok: false; err: string } {
  if (v === undefined) return { ok: true, value: {} };
  if (!isObj(v)) return { ok: false, err: `${field} must be an object` };
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) {
    if (insideKeys && !isInside(k)) return { ok: false, err: `${field}.${k} must be a relative path without ..` };
    if (insideVals ? !isInside(val) : !isNonEmptyStr(val)) {
      return { ok: false, err: `${field}.${k} ${insideVals ? "must be a relative path without .." : "must be a non-empty string"}` };
    }
    out[k] = val as string;
  }
  return { ok: true, value: out };
}

function parsePack(raw: unknown): { ok: true; data: Pack } | { ok: false; err: string } {
  if (!isObj(raw)) return { ok: false, err: "entry must be an object" };
  for (const k of Object.keys(raw)) {
    if (!PACK_KEYS.has(k)) return { ok: false, err: `unknown key "${k}"` };
  }
  if (!isNonEmptyStr(raw.name) || !/^[a-z0-9][a-z0-9._-]*$/i.test(raw.name)) return { ok: false, err: "name invalid" };
  if (RESERVED_NAMES.has(raw.name.toLowerCase())) return { ok: false, err: "name reserved name" };
  if (!isNonEmptyStr(raw.folder) || !/^[^\\/]+$/.test(raw.folder) || /^\.+$/.test(raw.folder)) {
    return { ok: false, err: "folder a folder name, not a path" };
  }
  const roots = parseStringArray(raw.roots, "roots", true, 1);
  if (!roots.ok) return { ok: false, err: roots.err };
  const preferred = parseStringArray(raw.preferred, "preferred", true);
  if (!preferred.ok) return { ok: false, err: preferred.err };
  const alias = parseRecord(raw.alias, "alias", true, true);
  if (!alias.ok) return { ok: false, err: alias.err };
  const exclude = parseStringArray(raw.exclude, "exclude", false);
  if (!exclude.ok) return { ok: false, err: exclude.err };
  const groups = parseRecord(raw.groups, "groups", false, false);
  if (!groups.ok) return { ok: false, err: groups.err };
  const files = parseStringArray(raw.files, "files", true);
  if (!files.ok) return { ok: false, err: files.err };
  const explicitOnly = parseStringArray(raw.explicitOnly, "explicitOnly", false);
  if (!explicitOnly.ok) return { ok: false, err: explicitOnly.err };
  const categories = parseStringArray(raw.categories, "categories", false);
  if (!categories.ok) return { ok: false, err: categories.err };
  const fileAliases = parseRecord(raw.fileAliases, "fileAliases", true, true);
  if (!fileAliases.ok) return { ok: false, err: fileAliases.err };
  for (const [k, val] of Object.entries(fileAliases.value)) {
    const firstSeg = val.split("/")[0]!.toLowerCase();
    if (RESERVED_NAMES.has(val.toLowerCase()) || RESERVED_NAMES.has(firstSeg)) {
      return { ok: false, err: `fileAliases.${k} targets reserved name "${val}"` };
    }
  }
  if (raw.recursive !== undefined && typeof raw.recursive !== "boolean") return { ok: false, err: "recursive must be a boolean" };
  if (raw.github !== undefined && !isNonEmptyStr(raw.github)) return { ok: false, err: "github must be a non-empty string" };
  if (raw.stars !== undefined && (typeof raw.stars !== "number" || !Number.isInteger(raw.stars) || raw.stars < 0)) {
    return { ok: false, err: "stars must be a non-negative integer" };
  }
  return {
    ok: true,
    data: {
      name: raw.name,
      folder: raw.folder,
      roots: roots.value,
      preferred: preferred.value,
      alias: alias.value,
      exclude: exclude.value,
      groups: groups.value,
      files: files.value,
      explicitOnly: explicitOnly.value,
      recursive: raw.recursive ?? false,
      ...(raw.github !== undefined ? { github: raw.github } : {}),
      ...(raw.stars !== undefined ? { stars: raw.stars } : {}),
      categories: categories.value,
      fileAliases: fileAliases.value,
    },
  };
}

function parseServer(raw: unknown): { ok: true; data: ServerConfig } | { ok: false; err: string } {
  if (!isObj(raw)) return { ok: false, err: "entry must be an object" };
  if (!isNonEmptyStr(raw.command)) return { ok: false, err: "command must be a non-empty string" };
  const args = raw.args === undefined ? [] : raw.args;
  if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) return { ok: false, err: "args must be an array of strings" };
  const description = raw.description === undefined ? "" : raw.description;
  if (typeof description !== "string") return { ok: false, err: "description must be a string" };
  if (raw.env !== undefined) {
    if (!isObj(raw.env) || !Object.values(raw.env).every((v) => typeof v === "string")) {
      return { ok: false, err: "env must be a string map" };
    }
  }
  if (raw.idleMinutes !== undefined && (typeof raw.idleMinutes !== "number" || !Number.isFinite(raw.idleMinutes) || raw.idleMinutes <= 0)) {
    return { ok: false, err: "idleMinutes must be a positive number" };
  }
  return {
    ok: true,
    data: {
      ...raw,
      command: raw.command,
      args: args as string[],
      description,
      ...(raw.env !== undefined ? { env: raw.env as Record<string, string> } : {}),
      ...(raw.idleMinutes !== undefined ? { idleMinutes: raw.idleMinutes as number } : {}),
    },
  };
}

export function loadPacks(file = PACKS_FILE) {
  const packs: Pack[] = [];
  const servers: Record<string, ServerConfig> = {};
  const errors: string[] = [];
  const bad = (what: string, why: string) => {
    errors.push(`${what}: ${why}`);
    console.error(`astral-router: warning: packs.json ${what} skipped: ${why}`);
  };
  let data: { packs?: unknown; servers?: unknown } = {};
  try {
    data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) ?? {};
  } catch (error) {
    bad("file", (error as Error).message);
  }
  for (const [i, entry] of (Array.isArray(data.packs) ? data.packs : []).entries()) {
    const parsed = parsePack(entry);
    const label = `pack ${(entry as { name?: unknown } | null)?.name ?? `#${i + 1}`}`;
    if (!parsed.ok) bad(label, parsed.err);
    else if (packs.some((p) => p.name.toLowerCase() === parsed.data.name.toLowerCase())) bad(label, "duplicate name");
    else packs.push(parsed.data);
  }
  for (const [name, entry] of Object.entries(data.servers ?? {})) {
    const parsed = parseServer(entry);
    if (parsed.ok) {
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
    } else bad(`server ${name}`, parsed.err);
  }
  return { packs, servers, errors };
}

// Hook-only fast path skips parsing packs.json when hook-cache.json v6 is valid; catalog.ts loads lazily on cache miss.
const hookFast = process.env.ASTRAL_HOOK_ONLY === "1";
const initial = hookFast ? { packs: [] as Pack[], servers: {} as Record<string, ServerConfig>, errors: [] as string[] } : loadPacks();
export const { packs, servers, errors: packErrors } = initial;
export const packMeta = new Map<string, Pack>(packs.map((p) => [p.name, p]));
