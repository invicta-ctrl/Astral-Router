// The catalog: skills from the packs and custom/, learning references and the AAS long tail. Read-only.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { type Pack, packs, PACKS_ROOT } from "./packs";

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
    throw new Error(`Refused: hidden by astral-router (tests, changelogs, templates, images, fonts). It is on disk at ${real}`);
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
  preferred: boolean; explicit: boolean;
};

export const skills = new Map<string, Skill>();
export const missing: string[] = [];
export const warnings: string[] = [];
export const sources = [...packs.map((p) => p.name), "custom"];
const taken = new Set<string>(); // lower-cased slugs, as Windows users would confuse case variants

export function dirents(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function words(text: string) {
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

type AddOptions = { main?: string; single?: boolean; preferred?: boolean; explicit?: boolean };

/** Returns false when the skill's file is absent or unreadable. */
function add(slug: string, source: string, dir: string, { main = "SKILL.md", single = false, preferred = false, explicit = false }: AddOptions = {}) {
  try {
    const root = realpathSync.native(dir);
    const file = realpathSync.native(join(root, main));
    if (!within(root, file) || ENV_NAME.test(basename(file))) return false;
    const text = readFileSync(file, "utf8");
    const key = slug.toLowerCase();
    if (key === "principles" || key === "aas" || taken.has(key)) {
      const warning = `duplicate slug "${slug}" in ${source} ignored`;
      if (!warnings.includes(warning)) warnings.push(warning);
      return true;
    }
    const about = description(text);
    const name = slug.slice(slug.lastIndexOf("/") + 1); // the pack prefix is not a keyword
    taken.add(key);
    skills.set(slug, {
      slug, source, root, main, only: single ? file : undefined, description: about, preferred, explicit,
      lines: text.replace(/\n$/, "").split("\n").length,
      slugWords: words(name), words: words(`${name} ${about}`),
    });
    return true;
  } catch {
    return false;
  }
}

/** The newest folder in PACKS_ROOT (or root) with this prefix. A single nested folder (GitHub archive layout) is unwrapped. */
export function stack(prefix: string, root = PACKS_ROOT) {
  const found = dirents(root)
    .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
    .map((e) => join(root, e.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!found[0]) return undefined;
  if (found.length > 1) warnings.push(`several "${prefix}*" folders, using ${basename(found[0])}`);
  const inner = dirents(found[0]);
  return inner.length === 1 && inner[0]!.isDirectory() ? join(found[0], inner[0]!.name) : found[0];
}

/** Every skill one level under the pack's roots: preferred ones by bare name, the rest as <pack>/<name>. */
function loadPack(pack: Pack) {
  const source = pack.name;
  const base = stack(pack.folder);
  if (!base) return void missing.push(`${source}/*`);
  const explicit = (name: string) => pack.explicitOnly.includes(name);
  const done = new Set<string>();
  for (const slug of pack.preferred) {
    const folder = pack.alias[slug] ?? slug;
    const dir = pack.roots.map((r) => join(base, r, folder)).find((d) => add(slug, source, d, { preferred: true, explicit: explicit(slug) }));
    if (dir) done.add(dir);
    else missing.push(`${source}/${slug}`);
  }
  const grouped = new Set<string>();
  for (const root of pack.roots) {
    for (const e of dirents(join(base, root))) {
      const dir = join(base, root, e.name);
      if (done.has(dir) || pack.exclude.includes(e.name) || !existsSync(join(dir, "SKILL.md"))) continue;
      const [prefix, target] = Object.entries(pack.groups).find(([p]) => e.name.startsWith(p)) ?? [];
      const slug = target ? target + e.name.slice(prefix!.length) : `${source}/${e.name}`;
      if (target) grouped.add(target);
      if (!add(slug, source, dir, { preferred: !!target, explicit: explicit(e.name) })) missing.push(`${source}/${slug}`);
    }
  }
  for (const target of Object.values(pack.groups)) {
    if (!grouped.has(target)) missing.push(`${source}/${target.replace(/\/$/, "")}`);
  }
  for (const pattern of pack.files) {
    const dir = join(base, dirname(pattern));
    const glob = new RegExp(`^${basename(pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
    for (const e of dirents(dir)) {
      const slug = e.name.replace(/\.md$/i, "");
      if (glob.test(e.name) && !add(slug, source, dir, { main: e.name, single: true, preferred: true, explicit: explicit(slug) })) {
        missing.push(`${source}/${e.name}`);
      }
    }
  }
}
packs.forEach(loadPack);

/** Bumped whenever the set of skills changes, so that anything derived from it can be rebuilt. */
export let version = 0;
let customStamp = "";

/** Re-reads custom/ (and CUSTOM_SKILLS_ROOT) when a skill there was added, removed or edited. */
export function refresh() {
  const found: [string, string][] = [];
  let stamp = "";
  for (const custom of [join(PACKS_ROOT, "custom"), process.env.CUSTOM_SKILLS_ROOT]) {
    if (!custom) continue;
    for (const e of dirents(custom)) {
      const dir = join(custom, e.name);
      try {
        const file = statSync(join(dir, "SKILL.md"));
        stamp += `${dir}|${file.mtimeMs}|${file.size}\n`;
        found.push([e.name, dir]);
      } catch {
        // no SKILL.md: not a skill
      }
    }
  }
  if (stamp === customStamp) return;
  customStamp = stamp;
  for (const s of skills.values()) {
    if (s.source !== "custom") continue;
    skills.delete(s.slug);
    taken.delete(s.slug.toLowerCase());
  }
  for (const [name, dir] of found) add(name, "custom", dir, { preferred: true });
  version++;
}
refresh();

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
  return { slug: `aas/${id}`, source: "aas", root, main: "SKILL.md", description: "", lines: 0, slugWords: new Set(), words: new Set(), preferred: false, explicit: false };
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
/** Splits a path into the skill it names and the rest. Slugs have one part, or two (<pack>/<name>). */
function locate(parts: string[]) {
  if (parts[0] === "aas" && parts.length > 1) return { skill: aasSkill(parts[1]!), rest: parts.slice(2) };
  const two = parts.length > 1 ? skills.get(`${parts[0]}/${parts[1]}`) : undefined;
  return two ? { skill: two, rest: parts.slice(2) } : { skill: skills.get(parts[0] ?? ""), rest: parts.slice(1) };
}

const isMainFile = (rest: string[]) => !rest.length || (rest.length === 1 && rest[0] === "SKILL.md");

/** Which skill a path names, where it is, and whether the path is its main file. */
export function named(path: string) {
  const { skill, rest } = locate(segments(path));
  return skill && { slug: skill.slug, root: skill.root, main: isMainFile(rest) };
}

export function readSkill(path: string, startLine?: number, endLine?: number) {
  refresh();
  const { skill, rest } = locate(segments(path));
  if (!skill) throw new Error(`Unknown skill in "${path}". Use fs_list or route_task.`);
  const isMain = isMainFile(rest);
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
  refresh();
  const parts = segments(path);
  const groups = packs.flatMap((p) => Object.values(p.groups).map((prefix) => ({ prefix, from: p.name })));
  const grouped = (prefix: string) => [...skills.keys()].filter((slug) => slug.startsWith(prefix));
  const inSource = (source: string) =>
    [...skills.values()].filter((s) => s.source === source && !groups.some((g) => s.slug.startsWith(g.prefix)));
  if (!parts.length) {
    // Only the preferred slugs are spelled out: every name of every pack would be thousands of words.
    return [
      ...sources.map((src) => {
        const all = inSource(src);
        const shown = all.filter((s) => s.preferred).map((s) => s.slug).join(", ");
        const more = all.filter((s) => !s.preferred).length;
        return `${src}: ${shown}${more ? ` (+${more} more: fs_list ${src})` : shown ? "" : "(none)"}`;
      }),
      ...groups.map((g) => `${g.prefix} (${grouped(g.prefix).length}, from ${g.from})`),
    ].join("\n");
  }
  const name = parts.join("/");
  if (groups.some((g) => g.prefix === `${name}/`)) return capped(grouped(`${name}/`));
  if (name === "aas") return `aas has ${aas.size} long-tail skills: find them with search_longtail instead of listing them.`;
  const sections: string[] = [];
  // Some names (ponytail, caveman, ...) are both a source and a skill: show both.
  if (sources.includes(name)) sections.push(`skills in source ${name}:\n${inSource(name).map((s) => s.slug).join("\n")}`);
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

export function readRef(id: string) {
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
