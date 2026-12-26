// stack-mcp: read-only catalog of agent skills over stdio, or bearer/OAuth-authenticated HTTP with --http.
// stdout belongs to the protocol: log with console.error only.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import {
  createMcpHandler, isLegacyRequest, McpServer, ResourceTemplate, WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { createOAuth } from "./oauth";
import { webhook } from "./webhook";

const HERE = import.meta.dir;
const HTTP = import.meta.main && process.argv.includes("--http");

// Bun only auto-loads .env from the working directory. Real environment variables win.
if (HTTP && existsSync(join(HERE, ".env"))) {
  for (const line of readFileSync(join(HERE, ".env"), "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]\w*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) process.env[m[1]!] ||= m[2]!;
  }
}

// ---- paths ----
const HIDDEN_DIR = /^(test|tests|fixtures|evals|\.github|\.changeset|\.git|node_modules|\.env.*)$/i;
const HIDDEN_FILE = /^(changelog\.md|\.env.*)$|\.(tmpl|png|jpe?g|gif|webp|svg|ico|bmp|tiff?|avif|heic|psd|ttf|otf|woff2?|eot)$/i;
const ENV_NAME = /^\.env/i;
const NO_ENV = "Refused: .env files are never served.";

function within(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/** Real path of parts under skill.root, or a refusal. The only way skill files are reached. */
function resolveIn(skill: Skill, parts: string[]) {
  if (parts.some((p) => ENV_NAME.test(p))) throw new Error(NO_ENV);
  let real: string;
  try {
    real = realpathSync.native(join(skill.root, ...parts));
  } catch {
    throw new Error(`Not found: ${[skill.slug, ...parts].join("/")}. Use fs_list to see the files.`);
  }
  const isDir = statSync(real).isDirectory();
  if (!within(skill.root, real) || (skill.only && !isDir && real !== skill.only)) {
    throw new Error("Refused: that path is outside the skill.");
  }
  const names = relative(skill.root, real).split(sep);
  if (names.some((n) => ENV_NAME.test(n))) throw new Error(NO_ENV);
  const last = names.pop()!;
  if (names.some((n) => HIDDEN_DIR.test(n)) || (isDir ? HIDDEN_DIR : HIDDEN_FILE).test(last)) {
    throw new Error(`Refused: hidden by stack-mcp (tests, changelogs, templates, images, fonts). It is on disk at ${real}`);
  }
  return real;
}

function segments(input: string) {
  const path = input.replace(/^skill:\/\//, "");
  const parts = path.split("/").filter((s) => s !== "" && s !== ".");
  // Windows ignores trailing dots and spaces, so they are refused along with "..".
  if (/[\0:\\]/.test(path) || path.startsWith("/") || parts.some((s) => /[ .]$/.test(s))) {
    throw new Error("Refused: use a relative path like <slug>/<file>.");
  }
  return parts;
}

// ---- catalog ----
export type Skill = {
  slug: string; source: string; root: string; main: string; only?: string;
  description: string; lines: number; slugWords: Set<string>; words: Set<string>;
};

// source, folder prefix, roots inside it, slugs
const CATALOG: [string, string, string[], string][] = [
  ["gstack", "garrytan-gstack", ["."], "office-hours plan-ceo-review plan-design-review autoplan browse qa design-review review build-check gstack-ship land-and-deploy careful guard canary"],
  ["mstack", "mattpocock-skills", ["skills/engineering", "skills/productivity"], "grill-me grilling to-spec to-tickets wayfinder domain-modeling codebase-design improve-codebase-architecture handoff retro teach wait-what writing-for-agents to-questionnaire research"],
  ["pstack", "cursor plugins", ["skills"], "poteto-mode blast-radius statechart create-verification-skill maintain-verification-skill create-formal-verification-skill no-comments no-prose show-me-your-work arena reframe sharpen"],
  ["superpowers", "obra-superpowers", ["skills"], "brainstorming subagent-driven-development dispatching-parallel-agents using-git-worktrees systematic-debugging test-driven-development verification-before-completion"],
  ["ecc", "affaan-m-ECC", ["skills"], "api-design backend-patterns security-review bun-runtime dmux-workflows mcp-dependency-review change-impact"],
  ["addyosmani", "addyosmani-agent-skills", ["skills"], "accessibility-engineering performance-optimization observability-and-instrumentation deprecation-and-migration"],
  ["anthropics", "anthropics-skills", ["skills"], "docx pdf pptx claude-api mcp-builder skill-creator doc-coauthoring"],
  ["ui-ux-pro-max", "nextlevelbuilder-ui-ux-pro-max", [".claude/skills"], "ui-ux-pro-max design-system ui-styling brand slides"],
  ["taste-skill", "Leonxlnx-taste-skill", ["skills"], "taste-skill taste-copywriting"],
  ["ponytail", "DietrichGebert-ponytail", ["skills"], "ponytail ponytail-audit ponytail-debt ponytail-gain ponytail-review ponytail-task-to-pr"],
];
const FOLDER_ALIAS: Record<string, string> = { "gstack-ship": "ship" };

export const skills = new Map<string, Skill>();
export const missing: string[] = [];
const warnings: string[] = [];
const sources = [...CATALOG.map((c) => c[0]), "caveman", "custom"];

const dirents = (dir: string) => (existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function words(text: string) {
  const stop = /^(a|an|and|are|as|at|be|by|for|from|how|i|in|into|is|it|its|me|my|of|on|or|our|that|the|this|to|use|we|when|with|you|your)$/;
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
      .filter((w) => !stop.test(w))
      .map((w) => (w.length > 3 ? w.replace(/(ing|ed|s)$/, "").replace(/e$/, "").replace(/([b-df-hj-np-tv-z])\1$/, "$1") : w)),
  );
}

function description(text: string) {
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  try {
    const value = (Bun.YAML.parse(front) as { description?: unknown } | null)?.description;
    if (typeof value === "string") return oneLine(value);
  } catch {
    // some upstream frontmatter is not valid YAML; fall through
  }
  return oneLine(/^description:\s*(.*)$/m.exec(front)?.[1] ?? "");
}

/** Returns false when the skill's file is absent or unreadable. */
function add(slug: string, source: string, dir: string, main = "SKILL.md", single = false) {
  try {
    const root = realpathSync.native(dir);
    const file = realpathSync.native(join(root, main));
    if (!within(root, file) || ENV_NAME.test(basename(file))) return false;
    const text = readFileSync(file, "utf8");
    const key = slug.toLowerCase();
    if (key === "principles" || key === "aas" || [...skills.keys()].some((k) => k.toLowerCase() === key)) {
      warnings.push(`duplicate slug "${slug}" in ${source} ignored`);
      return true;
    }
    const about = description(text);
    skills.set(slug, {
      slug, source, root, main, only: single ? file : undefined, description: about,
      lines: text.replace(/\n$/, "").split("\n").length,
      slugWords: words(slug), words: words(`${slug} ${about}`),
    });
    return true;
  } catch {
    return false;
  }
}

/** A single nested folder (GitHub archive layout) is unwrapped. */
function stack(prefix: string) {
  const found = dirents(HERE)
    .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
    .map((e) => join(HERE, e.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!found[0]) return undefined;
  if (found.length > 1) warnings.push(`several "${prefix}*" folders, using ${basename(found[0])}`);
  const inner = dirents(found[0]);
  return inner.length === 1 && inner[0]!.isDirectory() ? join(found[0], inner[0]!.name) : found[0];
}

for (const [source, prefix, roots, slugs] of CATALOG) {
  const base = stack(prefix);
  for (const slug of slugs.split(" ")) {
    const folder = FOLDER_ALIAS[slug] ?? slug;
    if (!base || !roots.some((r) => add(slug, source, join(base, r, folder)))) missing.push(`${source}/${slug}`);
  }
  if (source === "pstack") {
    const principles = base ? dirents(join(base, "skills")).filter((e) => e.name.startsWith("principle-")) : [];
    for (const e of principles) {
      const slug = `principles/${e.name.slice("principle-".length)}`;
      if (!add(slug, source, join(base!, "skills", e.name))) missing.push(`${source}/${slug}`);
    }
    if (!principles.length) missing.push("pstack/principles");
  }
}

const caveman = stack("JuliusBrussee-caveman");
if (!caveman) missing.push("caveman/*");
else {
  for (const e of dirents(join(caveman, "skills"))) {
    const dir = join(caveman, "skills", e.name);
    if (existsSync(join(dir, "SKILL.md")) && !add(e.name, "caveman", dir)) missing.push(`caveman/${e.name}`);
  }
  for (const e of dirents(join(caveman, "agents"))) {
    if (!/^cavecrew-.*\.md$/.test(e.name)) continue;
    if (!add(e.name.slice(0, -3), "caveman", join(caveman, "agents"), e.name, true)) missing.push(`caveman/${e.name}`);
  }
}

for (const custom of [join(HERE, "custom"), process.env.CUSTOM_SKILLS_ROOT]) {
  if (!custom) continue;
  for (const e of dirents(custom)) {
    if (existsSync(join(custom, e.name, "SKILL.md"))) add(e.name, "custom", join(custom, e.name));
  }
}

// ---- learning references (never routed) ----
export const refs = new Map<string, string>();
const books = stack("EbookFoundation-free-programming-books");
for (const [id, file] of [
  ["books-by-language", "books/free-programming-books-langs.md"],
  ["books-by-subject", "books/free-programming-books-subjects.md"],
  ["courses-en", "courses/free-courses-en.md"],
  ["cheatsheets", "more/free-programming-cheatsheets.md"],
  ["interactive-tutorials", "more/free-programming-interactive-tutorials-en.md"],
  ["playgrounds", "more/free-programming-playgrounds.md"],
] as const) {
  try {
    const real = realpathSync.native(join(books!, file));
    if (!within(realpathSync.native(books!), real) || ENV_NAME.test(basename(real))) throw new Error();
    refs.set(id, real);
  } catch {
    missing.push(`ref/${id}`);
  }
}

// ---- tier 2: AAS long tail, indexed from one JSON file, never walked, never routed ----
type AasEntry = { id: string; path: string; name: string; description: string; category: string; tags?: string[] };
export const aas = new Map<string, AasEntry>();
const aasRoot = process.env.AAS_ROOT || stack("sickn33-agentic-awesome-skills");
for (const file of aasRoot ? [join(aasRoot, "skills_index.json"), join(aasRoot, "data", "skills_index.json")] : []) {
  try {
    for (const e of JSON.parse(readFileSync(file, "utf8")) as AasEntry[]) {
      if (typeof e?.id === "string" && typeof e.path === "string") aas.set(e.id, e);
    }
    break;
  } catch {
    // try the fallback location; the parser's message is not logged as it can quote file content
  }
}
const aasProblem = aas.size ? "" : "AAS catalog unavailable: skills_index.json is missing or unreadable (set AAS_ROOT).";
if (aasProblem) warnings.push(aasProblem);

/** The index is untrusted: the folder comes from its path field and must stay inside <AAS_ROOT>/skills. */
function aasSkill(id: string): Skill {
  if (aasProblem) throw new Error(aasProblem);
  const entry = aas.get(id);
  if (!entry) throw new Error(`Unknown AAS id "${id}". Use search_longtail.`);
  let root: string, base: string;
  try {
    base = realpathSync.native(join(aasRoot!, "skills"));
    root = realpathSync.native(join(aasRoot!, entry.path));
    if (!statSync(root).isDirectory()) throw new Error();
  } catch {
    throw new Error(`Not found: the folder for aas/${id} is not on disk.`);
  }
  if (root === base || !within(base, root) || relative(base, root).split(sep).some((n) => ENV_NAME.test(n))) {
    throw new Error(`Refused: aas/${id} points outside the AAS skills folder.`);
  }
  return { slug: `aas/${id}`, source: "aas", root, main: "SKILL.md", description: "", lines: 0, slugWords: new Set(), words: new Set() };
}

export function searchLongtail(query: string, limit = 5) {
  if (aasProblem) throw new Error(aasProblem);
  const wanted = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!wanted.length) throw new Error("Empty query.");
  const hits: { e: AasEntry; score: number }[] = [];
  for (const e of aas.values()) {
    const title = `${e.id} ${e.name}`.toLowerCase();
    const rest = `${e.description} ${e.category} ${Array.isArray(e.tags) ? e.tags.join(" ") : ""}`.toLowerCase();
    if (!wanted.every((w) => title.includes(w) || rest.includes(w))) continue;
    // any id/name match outranks any number of description matches
    hits.push({ e, score: wanted.reduce((n, w) => n + (title.includes(w) ? 100 : 1), 0) });
  }
  if (!hits.length) return "No long-tail skill matches this query.";
  return hits
    .sort((a, b) => b.score - a.score || a.e.id.localeCompare(b.e.id))
    .slice(0, limit)
    .map(({ e }) => `aas/${e.id} — ${oneLine(String(e.description ?? ""))}`)
    .join("\n");
}

// ---- operations shared by tools and resources ----
const HINTS: [RegExp, string][] = [
  [/debug|\bbugs?\b|flaky|crash|failing|broken|stack ?trace/, "systematic-debugging"],
  [/\btdd\b|test[- ]driven|unit tests?/, "test-driven-development"],
  [/brainstorm|new feature|ideat/, "brainstorming"],
  [/bloat|over.?engineer|dead code|unused code|simplif/, "ponytail-audit"],
  [/tech(nical)? debt/, "ponytail-debt"],
  [/code review|review.*(diff|\bpr\b|pull request)/, "review ponytail-review"],
  [/\bship\b|open a pr\b|pull request/, "gstack-ship"],
  [/deploy|release/, "land-and-deploy canary"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz/, "security-review"],
  [/\bdocx\b|word doc/, "docx"],
  [/\bpdfs?\b/, "pdf"],
  [/\bpptx\b|powerpoint|slide deck|presentation/, "pptx"],
  [/landing page|web ?site|web ?page|hero section/, "taste-skill ui-ux-pro-max"],
  [/\bui\b|\bux\b|front.?end|dashboard/, "ui-ux-pro-max"],
  [/accessib|a11y|wcag/, "accessibility-engineering"],
  [/performance|latency|\bslow\b|optimi[sz]/, "performance-optimization"],
  [/observab|logging|metrics|tracing/, "observability-and-instrumentation"],
  [/deprecat|migrat/, "deprecation-and-migration"],
  [/\bapi\b|endpoint/, "api-design"],
  [/\bmcp\b/, "mcp-builder"],
  [/architecture|refactor/, "codebase-design improve-codebase-architecture"],
  [/worktree/, "using-git-worktrees"],
  [/subagent|parallel agents/, "subagent-driven-development dispatching-parallel-agents"],
];
const PROSE_SKILLS = new Set(["caveman", "ultracave", "megacave", "caveman-review"]);

const df = new Map<string, number>();
for (const s of skills.values()) for (const w of s.words) df.set(w, (df.get(w) ?? 0) + 1);

export function route(task: string, limit = 3): Skill[] {
  const text = task.toLowerCase();
  const asked = words(text);
  const bonus = new Map<string, number>();
  for (const [pattern, slugs] of HINTS) {
    if (pattern.test(text)) slugs.split(" ").forEach((slug, i) => bonus.set(slug, (bonus.get(slug) ?? 0) + 100 - i));
  }
  const prose = /caveman|cave[ -]?mode|terse[ -]prose/.test(text);
  return [...skills.values()]
    .filter((s) => prose || !PROSE_SKILLS.has(s.slug))
    .map((s) => {
      let score = bonus.get(s.slug) ?? 0;
      for (const w of asked) if (s.words.has(w)) score += Math.log(skills.size / df.get(w)!) * (s.slugWords.has(w) ? 2 : 1);
      return { s, score };
    })
    .filter((m) => m.score >= 2) // a single very common word is not a match
    .sort((a, b) => b.score - a.score || a.s.slug.localeCompare(b.s.slug))
    .slice(0, limit)
    .map((m) => m.s);
}

function routeText(task: string, limit: number) {
  const found = route(task, limit);
  if (!found.length) return "No skill matches this task. Try search_longtail for niche topics, or browse with fs_list.";
  return found
    .map((s) => [
      `${s.slug} (${s.source}, ${s.lines} lines)`,
      `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
      `  SKILL_ROOT: ${s.root}`,
      `  read_skill path: ${s.slug}`,
    ].join("\n"))
    .join("\n\n");
}

/** Splits a path into the skill it names and the rest. */
function locate(parts: string[]) {
  if (parts[0] === "aas" && parts.length > 1) return { skill: aasSkill(parts[1]!), rest: parts.slice(2) };
  const n = parts[0] === "principles" ? 2 : 1;
  return { skill: skills.get(parts.slice(0, n).join("/")), rest: parts.slice(n) };
}

export function readSkill(path: string, startLine?: number, endLine?: number) {
  const { skill, rest } = locate(segments(path));
  if (!skill) throw new Error(`Unknown skill in "${path}". Use fs_list or route_task.`);
  const isMain = !rest.length || (rest.length === 1 && rest[0] === "SKILL.md");
  const real = resolveIn(skill, isMain ? [skill.main] : rest);
  if (statSync(real).isDirectory()) throw new Error(`"${path}" is a folder; list it with fs_list.`);
  const bytes = readFileSync(real);
  let text: string;
  try {
    if (bytes.includes(0)) throw new Error();
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`Binary file, not served as text. Real path: ${real}`);
  }
  if (startLine !== undefined || endLine !== undefined) {
    const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const from = startLine ?? 1;
    if (from > lines.length || (endLine !== undefined && endLine < from)) {
      throw new Error(`Bad line range: the file has ${lines.length} lines.`);
    }
    text = lines.slice(from - 1, endLine).join("");
  }
  return `<!-- SKILL_ROOT: ${skill.root} | SOURCE: ${skill.source} -->\n${text}`;
}

function files(skill: Skill, dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, e.name);
    const rel = relative(skill.root, path).split(sep);
    if (e.isDirectory()) {
      if (!HIDDEN_DIR.test(e.name)) out.push(...files(skill, path));
    } else if (!HIDDEN_FILE.test(e.name)) {
      try {
        if (e.isSymbolicLink()) resolveIn(skill, rel);
        out.push(`${skill.slug}/${rel.join("/")}`);
      } catch {
        // links that leave the skill are not listed
      }
    }
  }
  return out;
}

const MAX_LIST = 200;
function capped(lines: string[]) {
  if (lines.length <= MAX_LIST) return lines.join("\n");
  return `${lines.slice(0, MAX_LIST).join("\n")}\n(listing cut: showing ${MAX_LIST} of ${lines.length}; list a subfolder to see more)`;
}

export function fsList(path = "") {
  const parts = segments(path);
  const all = [...skills.values()];
  const principles = all.filter((s) => s.slug.startsWith("principles/")).map((s) => s.slug);
  const inSource = (source: string) =>
    all.filter((s) => s.source === source && !s.slug.startsWith("principles/")).map((s) => s.slug);
  if (!parts.length) {
    return [
      ...sources.map((src) => `${src}: ${inSource(src).join(", ") || "(none)"}`),
      `principles/ (${principles.length}, from pstack)`,
    ].join("\n");
  }
  const name = parts.join("/");
  if (name === "principles") return capped(principles);
  if (name === "aas") return `aas has ${aas.size} long-tail skills: find them with search_longtail instead of listing them.`;
  const sections: string[] = [];
  // Some names (ponytail, caveman, ...) are both a source and a skill: show both.
  if (sources.includes(name)) sections.push(`skills in source ${name}:\n${capped(inSource(name))}`);
  const { skill, rest } = locate(parts);
  if (skill) {
    let listing: string[];
    if (skill.only) {
      if (rest.length) resolveIn(skill, rest);
      listing = [`${skill.slug}/${skill.main}`];
    } else {
      const real = resolveIn(skill, rest);
      listing = statSync(real).isDirectory() ? files(skill, real) : [name];
    }
    sections.push(`files in ${name}:\n${capped(listing)}`);
  }
  if (!sections.length) throw new Error(`Nothing called "${path}". Call fs_list with no path.`);
  return sections.join("\n\n");
}

function readRef(id: string) {
  const file = refs.get(id);
  if (!file) throw new Error(`Unknown ref "${id}". Known: ${[...refs.keys()].join(", ")}`);
  return readFileSync(file, "utf8");
}

export function lookupRef(query: string, maxHits = 10) {
  const wanted = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!wanted.length) throw new Error("Empty query.");
  const hits: string[] = [];
  for (const id of refs.keys()) {
    const headings: string[] = [];
    readRef(id).split(/\r?\n/).forEach((line, i) => {
      const h = /^(#{1,6})\s+(.*)/.exec(line);
      if (h) {
        headings.length = h[1]!.length - 1;
        headings[h[1]!.length - 1] = h[2]!.trim();
      } else if (line.trim()) {
        const heading = headings.filter(Boolean).join(" > ");
        const hay = `${heading} ${line}`.toLowerCase();
        if (wanted.every((w) => hay.includes(w))) hits.push(`${id}:${i + 1} [${heading}] ${line.trim()}`);
      }
    });
  }
  if (!hits.length) return "No matches.";
  const shown = hits.slice(0, maxHits);
  if (hits.length > shown.length) shown.push(`(showing ${maxHits} of ${hits.length} matches)`);
  return shown.join("\n");
}

// ---- MCP server ----
export function createServer() {
  const server = new McpServer({ name: "stack-mcp", title: "Astral Router", version: "1.0.0" });
  const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
  const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

  server.registerTool("route_task", {
    description: "Find the skills that fit a task. Returns the best matches with the path to pass to read_skill.",
    inputSchema: z.object({ task: z.string().min(1).max(4000), limit: z.number().int().min(1).max(10).default(3) }),
    annotations,
  }, async ({ task, limit }) => reply(routeText(task, limit)));

  server.registerTool("fs_list", {
    description: "Browse the catalog: no path for sources and skills; a source, 'principles', a skill, or a folder in a skill.",
    inputSchema: z.object({ path: z.string().max(500).optional() }),
    annotations,
  }, async ({ path }) => reply(fsList(path)));

  server.registerTool("read_skill", {
    description: "Read a skill file. path: <slug> (its SKILL.md), principles/<name>, aas/<id>, or any of these plus /<file>. Optional 1-based line range.",
    inputSchema: z.object({
      path: z.string().min(1).max(500),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
    }),
    annotations,
  }, async ({ path, startLine, endLine }) => reply(readSkill(path, startLine, endLine)));

  server.registerTool("lookup_ref", {
    description: "Search free programming books, courses, cheatsheets, tutorials and playgrounds. All words must match a line or its headings.",
    inputSchema: z.object({ query: z.string().min(1).max(200), maxHits: z.number().int().min(1).max(50).default(10) }),
    annotations,
  }, async ({ query, maxHits }) => reply(lookupRef(query, maxHits)));

  server.registerTool("search_longtail", {
    description: "Search the long-tail AAS catalog. Only when route_task has no direct match for a niche framework, tool or domain. Open a result with read_skill aas/<id>.",
    inputSchema: z.object({ query: z.string().min(1).max(200), limit: z.number().int().min(1).max(15).default(5) }),
    annotations,
  }, async ({ query, limit }) => reply(searchLongtail(query, limit)));

  const markdown = "text/markdown";
  server.registerResource(
    "skill",
    new ResourceTemplate("skill://{+uriPath}", {
      list: async () => ({
        resources: [...skills.values()].map((s) => ({
          uri: `skill://${s.slug}/SKILL.md`, name: s.slug, description: s.description, mimeType: markdown,
        })),
      }),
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
  return server;
}

// ---- transports ----
async function serveHttp() {
  const token = process.env.STACK_MCP_TOKEN ?? "";
  if (token.length < 32) {
    console.error("stack-mcp: STACK_MCP_TOKEN is missing or shorter than 32 characters; not starting HTTP.");
    process.exit(1);
  }
  const port = Number(process.env.STACK_MCP_PORT ?? 8787);
  const clientId = process.env.STACK_MCP_GITHUB_CLIENT_ID ?? "";
  const userId = process.env.STACK_MCP_GITHUB_USER_ID ?? "";
  if ((clientId || userId) && !(/^[A-Za-z0-9._-]{10,60}$/.test(clientId) && /^[1-9]\d{0,14}$/.test(userId))) {
    console.error("stack-mcp: GitHub sign-in needs both STACK_MCP_GITHUB_CLIENT_ID (the OAuth app's client ID) and " +
      "STACK_MCP_GITHUB_USER_ID (your numeric GitHub user ID), or neither; not starting HTTP.");
    process.exit(1);
  }
  const github = clientId ? { clientId, userId: Number(userId) } : undefined;
  const oauth = createOAuth({ token, port, publicHost: process.env.STACK_MCP_PUBLIC_HOST, github });
  const hookSecret = process.env.STACK_MCP_WEBHOOK_SECRET ?? "";
  const maxRequestBodySize = 1024 * 1024;
  const fail = (reason: string) => {
    console.error(`stack-mcp: cannot listen on 127.0.0.1:${port}: ${reason}`);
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
  const modern = createMcpHandler(createServer, { legacy: "reject", responseMode: "json", maxRequestBodySize });

  async function mcp(request: Request) {
    const denied = oauth.guard(request);
    if (denied) return denied;
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
    if (!(await isLegacyRequest(request, undefined, { maxRequestBodySize }))) return modern.fetch(request);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await createServer().connect(transport);
    return transport.handleRequest(request);
  }

  try {
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      maxRequestBodySize,
      idleTimeout: 60, // must exceed the 15 s heartbeat of open MCP streams; the default of 10 cuts them off
      development: false,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === "/health") return Response.json({ status: "ok", name: "stack-mcp" });
        if (pathname === "/mcp") return mcp(request);
        if (pathname === "/github-webhook" && hookSecret.length >= 32) {
          return webhook(request, hookSecret, () => writeFileSync(join(HERE, "update.request"), ""));
        }
        return oauth.handle(request) ?? new Response("Not found", { status: 404 });
      },
      error: () => new Response("Internal error", { status: 500 }),
    });
  } catch (error) {
    fail((error as { code?: string }).code === "EADDRINUSE" ? "the port is already in use" : String(error));
  }
  console.error(`stack-mcp: listening on http://127.0.0.1:${port}/mcp`);
}

if (import.meta.main) {
  for (const w of warnings) console.error(`stack-mcp: warning: ${w}`);
  const counts = sources.map((src) => `${src} ${[...skills.values()].filter((s) => s.source === src).length}`);
  console.error(`stack-mcp: ${skills.size} skills (${counts.join(", ")}), ${refs.size} refs, ${aas.size} aas indexed; missing: ${missing.join(", ") || "none"}`);
  if (HTTP) await serveHttp();
  else serveStdio(createServer);
}
