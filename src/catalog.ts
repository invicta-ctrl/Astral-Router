// The catalog: skills from the packs and custom/, learning references and the AAS long tail. Read-only.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadPacks, type Pack, PACKS_FILE, packMeta, packs, PACKS_ROOT, REPO } from "./packs";
export { packMeta };

// ---- paths ----
const HIDDEN_DIR = /^(test|tests|fixtures|evals|\.github|\.changeset|\.git|node_modules|\.env.*)$/i;
const HIDDEN_FILE = /^(changelog\.md|\.env.*)$|\.(tmpl|png|jpe?g|gif|webp|svg|ico|bmp|tiff?|avif|heic|psd|ttf|otf|woff2?|eot)$/i;
const ENV_NAME = /^\.env/i;
const NO_ENV = "Refused: .env files are never served.";
const CACHE_VERSION = 6;

function within(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

/** Real path of parts under skill.root, or a refusal. The only way skill files are reached. */
function resolveIn(skill: Skill, parts: string[]) {
  if (!skill.root) throw new Error("Refused: hook-only catalog cannot serve files.");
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
  /** Internal fast-path fields populated on disk-cache hydration to avoid allocating 5,000 Sets on short-lived hooks. */
  _wordsPadded?: string; _slugWordsPadded?: string; _wordsCount?: number;
};

export const skills = new Map<string, Skill>();
export const canonicalAliases = new Map<string, string[]>();
export const missing: string[] = [];
export const warnings: string[] = [];
export const sources = [...packs.map((p) => p.name), "custom"];
const taken = new Set<string>(); // lower-cased slugs, as Windows users would confuse case variants
const skillBaseKey = new Map<string, string>(); // registered slug -> canonicalAliases key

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
    const parsed = Bun.YAML.parse(front) as { description?: unknown; title?: unknown } | null;
    if (typeof parsed?.description === "string") return oneLine(parsed.description);
    if (typeof parsed?.title === "string") return oneLine(parsed.title);
  } catch {
    // some upstream frontmatter is not valid YAML; fall through
  }
  const desc = oneLine(/^description:\s*(.*)$/m.exec(front)?.[1] ?? "");
  if (desc) return desc;
  return oneLine(/^title:\s*(.*)$/m.exec(front)?.[1] ?? "");
}

function frontmatterName(text: string) {
  const front = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? "";
  try {
    const value = (Bun.YAML.parse(front) as { name?: unknown } | null)?.name;
    if (typeof value === "string") return oneLine(value);
  } catch {
    // fall through to regex
  }
  return oneLine(/^name:\s*(.*)$/m.exec(front)?.[1] ?? "");
}

type AddOptions = { main?: string; single?: boolean; preferred?: boolean; explicit?: boolean; canonicalDir?: boolean };

/** Returns false when the skill's file is absent or unreadable. Never silently drops duplicates. */
function add(slug: string, source: string, dir: string, { main = "SKILL.md", single = false, preferred = false, explicit = false, canonicalDir = false }: AddOptions = {}) {
  try {
    if (ENV_NAME.test(basename(main))) return false;
    const root = canonicalDir ? dir : realpathSync.native(dir);
    const candidate = join(root, main);
    const st = lstatSync(candidate);
    if (!st.isFile() && !st.isSymbolicLink()) return false;
    const file = st.isSymbolicLink() ? realpathSync.native(candidate) : candidate;
    if (!within(root, file) || ENV_NAME.test(basename(file))) return false;
    const text = readFileSync(file, "utf8");
    const baseName = slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
    const isTaken = (s: string) => {
      const k = s.toLowerCase();
      return k === "principles" || k === "aas" || taken.has(k);
    };
    let finalSlug = slug;
    let finalPreferred = preferred;
    if (isTaken(finalSlug)) {
      if (!finalSlug.includes("/")) {
        finalSlug = `${source}/${finalSlug}`;
        finalPreferred = false;
      }
      if (isTaken(finalSlug)) {
        const stem = finalSlug;
        let n = 2;
        while (isTaken(`${stem}-${n}`)) n++;
        finalSlug = `${stem}-${n}`;
        finalPreferred = false;
      }
    }
    const about = description(text);
    const name = finalSlug.slice(finalSlug.lastIndexOf("/") + 1); // the pack prefix is not a keyword
    taken.add(finalSlug.toLowerCase());
    skills.set(finalSlug, {
      slug: finalSlug, source, root, main, only: single ? file : undefined, description: about, preferred: finalPreferred, explicit,
      lines: text.replace(/\n$/, "").split("\n").length,
      slugWords: words(name), words: words(`${name} ${about}`),
    });
    const aliases = canonicalAliases.get(baseName);
    if (aliases) {
      if (!aliases.includes(finalSlug)) aliases.push(finalSlug);
    } else {
      canonicalAliases.set(baseName, [finalSlug]);
    }
    skillBaseKey.set(finalSlug, baseName);
    return true;
  } catch {
    return false;
  }
}

/** The newest folder in PACKS_ROOT (or root) with this prefix. A single nested folder (GitHub archive layout) is unwrapped. */
export function stack(prefix: string, root = PACKS_ROOT, silent = false) {
  const found = dirents(root)
    .filter((e) => e.isDirectory() && e.name.startsWith(prefix))
    .map((e) => join(root, e.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!found[0]) return undefined;
  if (!silent && found.length > 1) warnings.push(`several "${prefix}*" folders, using ${basename(found[0])}`);
  const inner = dirents(found[0]);
  return inner.length === 1 && inner[0]!.isDirectory() ? join(found[0], inner[0]!.name) : found[0];
}

/** Loads skills under the pack's roots (root SKILL.md, preferred bare slugs, flat or recursive subdirectories, and file globs). */
function loadPack(pack: Pack) {
  const source = pack.name;
  const rawBase = stack(pack.folder);
  if (!rawBase) return void missing.push(`${source}/*`);
  let base: string;
  try {
    base = realpathSync.native(rawBase);
  } catch {
    return void missing.push(`${source}/*`);
  }
  const explicit = (name: string) => pack.explicitOnly.includes(name);
  const done = new Set<string>();
  const loadedPreferred = new Set<string>();
  const realRoots = new Map<string, string>();
  for (const root of pack.roots) {
    try {
      const realRoot = realpathSync.native(join(base, root));
      if (!within(base, realRoot)) continue;
      realRoots.set(root, realRoot);
    } catch {
      // missing root handled naturally
    }
  }

  for (const root of pack.roots) {
    const rootDir = realRoots.get(root);
    if (!rootDir) continue;
    const rootSkillFile = join(rootDir, "SKILL.md");
    let text = "";
    try {
      const st = lstatSync(rootSkillFile);
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      const realFile = st.isSymbolicLink() ? realpathSync.native(rootSkillFile) : rootSkillFile;
      if (!within(rootDir, realFile) || ENV_NAME.test(basename(realFile))) continue;
      text = readFileSync(realFile, "utf8");
    } catch {
      continue;
    }
    const aliasSlug = pack.fileAliases["SKILL.md"];
    const firstPreferred = pack.preferred[0];
    const preferredFallback =
      !aliasSlug && firstPreferred && !existsSync(join(rootDir, pack.alias[firstPreferred] ?? firstPreferred, "SKILL.md"))
        ? firstPreferred
        : undefined;
    const rawSlug = aliasSlug ?? preferredFallback ?? (frontmatterName(text) || source);
    const isPreferred = pack.preferred.includes(rawSlug) || Boolean(aliasSlug);
    const slug = isPreferred || rawSlug.includes("/") ? rawSlug : `${source}/${rawSlug}`;
    if (add(slug, source, rootDir, { preferred: isPreferred, explicit: explicit(rawSlug), canonicalDir: true })) {
      done.add(rootDir);
      if (pack.preferred.includes(rawSlug)) loadedPreferred.add(rawSlug);
    } else {
      missing.push(`${source}/${rawSlug}`);
    }
  }

  for (const slug of pack.preferred) {
    if (loadedPreferred.has(slug)) continue;
    const folder = pack.alias[slug] ?? slug;
    const dir = pack.roots
      .map((r) => realRoots.get(r))
      .filter((r): r is string => Boolean(r))
      .map((r) => join(r, folder))
      .find((d) => add(slug, source, d, { preferred: true, explicit: explicit(slug) }));
    if (dir) {
      try {
        done.add(realpathSync.native(dir));
      } catch {
        done.add(dir);
      }
    } else missing.push(`${source}/${slug}`);
  }
  const grouped = new Set<string>();
  const walked = new Set<string>();
  const walkRoot = (dir: string, relParts: string[]) => {
    for (const e of dirents(dir)) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      if (e.name.startsWith(".") || HIDDEN_DIR.test(e.name) || pack.exclude.includes(e.name)) continue;
      const nextDir = join(dir, e.name);
      let realNext: string;
      try {
        realNext = realpathSync.native(nextDir);
        if (!statSync(realNext).isDirectory()) continue;
      } catch {
        continue;
      }
      if (!within(base, realNext)) continue;
      if (done.has(realNext) || walked.has(realNext)) continue;
      const nextRel = [...relParts, e.name];
      const relSlug = nextRel.join("/");
      const [prefix, target] = nextRel.length === 1
        ? (Object.entries(pack.groups).find(([p]) => e.name.startsWith(p)) ?? [])
        : [];
      const slug = target ? target + e.name.slice(prefix!.length) : `${source}/${relSlug}`;
      if (add(slug, source, realNext, { preferred: !!target, explicit: explicit(e.name) || explicit(relSlug), canonicalDir: true })) {
        if (target) grouped.add(target);
        done.add(realNext);
      } else if (pack.recursive) {
        walked.add(realNext);
        walkRoot(realNext, nextRel);
      }
    }
  };
  for (const root of pack.roots) {
    const realRoot = realRoots.get(root);
    if (realRoot) {
      walked.add(realRoot);
      walkRoot(realRoot, []);
    }
  }
  for (const target of Object.values(pack.groups)) {
    if (!grouped.has(target)) missing.push(`${source}/${target.replace(/\/$/, "")}`);
  }
  for (const pattern of pack.files) {
    const rawDir = join(base, dirname(pattern));
    let dir: string;
    try {
      dir = realpathSync.native(rawDir);
      if (!within(base, dir)) continue;
    } catch {
      continue;
    }
    const glob = new RegExp(`^${basename(pattern).replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
    for (const e of dirents(dir)) {
      if (!glob.test(e.name)) continue;
      const aliasTarget = pack.fileAliases[e.name] ?? pack.fileAliases[pattern];
      const slug = aliasTarget ?? e.name.replace(/\.md$/i, "");
      const isPreferred = !slug.includes("/") || pack.preferred.includes(slug);
      if (!add(slug, source, dir, { main: e.name, single: true, preferred: isPreferred, explicit: explicit(slug), canonicalDir: true })) {
        missing.push(`${source}/${e.name}`);
      }
    }
  }
}

// ---- deterministic mtime+size-validated catalog disk cache ----
// Compact tuple encoding cuts catalog-cache.json from ~2.6MB to ~750KB (~10-15ms hydrate).
type CachedSkillTuple = [
  slug: string,
  source: string,
  relRoot: string,
  main: string,
  onlyRel: string,
  description: string,
  lines: number,
  slugWordsStr: string,
  wordsStr: string,
  flags: number,
  baseKey: string,
];

type CachedPackCheck = {
  name: string;
  base: string;
  baseMtimeMs: number;
  roots: Array<{ path: string; mtimeMs: number }>;
};

type CatalogCachePayload = {
  version: number;
  packsRoot: string;
  packsStat: string;
  rootDirCount: number;
  packChecks: CachedPackCheck[];
  aasPart: string;
  skills: CachedSkillTuple[];
  canonicalAliases: [string, string[]][];
  missing: string[];
  warnings: string[];
  refs: [string, string][];
  skillDf: Record<string, number>;
  skillAvgWords: number;
  aasCount: number;
  aasRare: Record<string, number>;
  aasKeyWords: string[];
  aasProblem: string;
};

// Single directory listing of PACKS_ROOT shared by stack lookups during startup fingerprinting.
const rootDirs = dirents(PACKS_ROOT).filter((e) => e.isDirectory()).map((e) => e.name);

function stackFast(prefix: string): string | undefined {
  const matched = rootDirs.filter((n) => n.startsWith(prefix)).map((n) => join(PACKS_ROOT, n));
  if (!matched.length) return undefined;
  if (matched.length > 1) matched.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const top = matched[0]!;
  const inner = dirents(top);
  return inner.length === 1 && inner[0]!.isDirectory() ? join(top, inner[0]!.name) : top;
}

function resolveAasIndexFile(root: string | undefined): { file: string; mtimeMs: number; size: number } | null {
  if (!root) return null;
  for (const file of [join(root, "skills_index.json"), join(root, "data", "skills_index.json")]) {
    try {
      const st = statSync(file);
      if (st.isFile()) return { file, mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      // try fallback
    }
  }
  return null;
}

function currentPacksStat(): string {
  try {
    const st = statSync(PACKS_FILE);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

const aasRoot = process.env.AAS_ROOT || stackFast("sickn33-agentic-awesome-skills");
const aasIndexMeta = resolveAasIndexFile(aasRoot);
const currentAasPart = aasIndexMeta ? `${aasIndexMeta.file}@${aasIndexMeta.mtimeMs}:${aasIndexMeta.size}` : "aas=none";
const packsStatNow = currentPacksStat();

function computePackChecks(): CachedPackCheck[] {
  return packs.map((p) => {
    const base = stackFast(p.folder) ?? "";
    if (!base) return { name: p.name, base: "", baseMtimeMs: -1, roots: [] };
    let baseMtimeMs = -1;
    try {
      baseMtimeMs = statSync(base).mtimeMs;
    } catch {
      baseMtimeMs = -1;
    }
    const roots = p.roots.map((r) => {
      const rd = join(base, r);
      try {
        return { path: rd, mtimeMs: statSync(rd).mtimeMs };
      } catch {
        return { path: rd, mtimeMs: -1 };
      }
    });
    return { name: p.name, base, baseMtimeMs, roots };
  });
}

function hookPackChecksValid(checks: CachedPackCheck[]): boolean {
  if (!checks.length) return false;
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i];
    if (!c || typeof c !== "object" || typeof c.name !== "string" || typeof c.base !== "string" || typeof c.baseMtimeMs !== "number" || !Array.isArray(c.roots)) {
      return false;
    }
    if (!c.base) continue;
    try {
      if (statSync(c.base).mtimeMs !== c.baseMtimeMs) return false;
    } catch {
      return false;
    }
    for (const r of c.roots) {
      if (!r || typeof r.path !== "string" || typeof r.mtimeMs !== "number") return false;
      let cur = -1;
      try { cur = statSync(r.path).mtimeMs; } catch { cur = -1; }
      if (cur !== r.mtimeMs) return false;
    }
  }
  return true;
}

function ensurePacksLoaded() {
  if (packs.length) return;
  const loaded = loadPacks();
  packs.push(...loaded.packs);
  for (const p of loaded.packs) packMeta.set(p.name, p);
}

function packChecksStillValid(checks: CachedPackCheck[]): boolean {
  if (checks.length !== packs.length) return false;
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i]!;
    if (c.name !== packs[i]!.name) return false;
    if (!c.base) {
      if (stackFast(packs[i]!.folder)) return false;
      continue;
    }
    try {
      if (statSync(c.base).mtimeMs !== c.baseMtimeMs) return false;
    } catch {
      return false;
    }
    for (const r of c.roots) {
      let cur = -1;
      try {
        cur = statSync(r.path).mtimeMs;
      } catch {
        cur = -1;
      }
      if (cur !== r.mtimeMs) return false;
    }
  }
  return true;
}

function resolveCachePath(): string | null {
  if (process.env.ASTRAL_CATALOG_CACHE?.toLowerCase() === "off") return null;
  try {
    const dir = process.env.ASTRAL_DATA ? join(process.env.ASTRAL_DATA) : join(REPO, "data");
    mkdirSync(dir, { recursive: true });
    return join(dir, "catalog-cache.json");
  } catch {
    return null;
  }
}

let cachedAasStats: { count: number; rare: Record<string, number>; keyWords: Set<string> | null; keyWordsArr?: string[]; keyWordsPadded?: string; problem: string } | null = null;
let cachedSkillDf: { df: Record<string, number>; average: number; packCount: number } | null = null;
let cacheHit = false;
let cacheFileUsed: string | null = null;

export function getCachedSkillDf(): { df: Record<string, number>; average: number; packCount: number } | null {
  return cachedSkillDf;
}

export function catalogCacheStatus() {
  return {
    hit: cacheHit,
    path: cacheFileUsed,
    disabled: process.env.ASTRAL_CATALOG_CACHE?.toLowerCase() === "off",
  };
}

export const refs = new Map<string, string>();
let refsLoadedFromCache = false;

function loadRefsFromDisk() {
  const books = stackFast("EbookFoundation-free-programming-books");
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
}

class HydratedSkill implements Skill {
  slug: string;
  source: string;
  root: string;
  main: string;
  only?: string;
  description: string;
  lines: number;
  preferred: boolean;
  explicit: boolean;
  _wordsPadded: string;
  _slugWordsPadded: string;
  _wordsCount: number;
  private _swStr: string;
  private _wStr: string;
  private _swCache: Set<string> | null = null;
  private _wCache: Set<string> | null = null;

  constructor(
    slug: string,
    source: string,
    root: string,
    main: string,
    only: string | undefined,
    description: string,
    lines: number,
    swStr: string,
    wStr: string,
    preferred: boolean,
    explicit: boolean,
    precomputedWordsCount?: number,
  ) {
    this.slug = slug;
    this.source = source;
    this.root = root;
    this.main = main;
    if (only) this.only = only;
    this.description = description;
    this.lines = lines;
    this.preferred = preferred;
    this.explicit = explicit;
    this._swStr = swStr;
    this._wStr = wStr;
    this._wordsPadded = wStr ? ` ${wStr} ` : " ";
    this._slugWordsPadded = swStr ? ` ${swStr} ` : " ";
    if (precomputedWordsCount !== undefined) {
      this._wordsCount = precomputedWordsCount;
    } else {
      let wordsCount = 0;
      if (wStr) {
        wordsCount = 1;
        for (let i = 0; i < wStr.length; i++) if (wStr.charCodeAt(i) === 32) wordsCount++;
      }
      this._wordsCount = wordsCount;
    }
  }

  get slugWords(): Set<string> {
    return (this._swCache ??= this._swStr ? new Set(this._swStr.split(" ")) : new Set());
  }
  set slugWords(v: Set<string>) {
    this._swCache = v;
  }

  get words(): Set<string> {
    return (this._wCache ??= this._wStr ? new Set(this._wStr.split(" ")) : new Set());
  }
  set words(v: Set<string>) {
    this._wCache = v;
  }
}

type HookSkillTuple = [
  slug: string,
  source: string,
  shortDesc: string,
  slugWordsStr: string,
  wordsStr: string,
  flags: number,
  wordsCount: number,
];

type HookCachePayload = {
  version: number;
  packsRoot: string;
  packsStat: string;
  rootDirCount: number;
  packChecks: CachedPackCheck[];
  aasPart: string;
  packCategories: Record<string, string[]>;
  skills: HookSkillTuple[];
  dupAliases: [string, string[]][];
  skillDf: Record<string, number>;
  skillAvgWords: number;
};

const HOOK_HINT_SLUGS = new Set([
  "improve-codebase-architecture", "software-architecture", "grug-brain-skill", "contrarian", "subagent-driven-development", "teach",
  "writing-plans", "research-deep", "research-report", "systematic-debugging", "test-driven-development", "verification-before-completion",
  "ui-ux-pro-max", "accessibility-engineering", "security-review", "bug-bounty", "agentic-app-audit",
  "cybersecurity/building-incident-response-playbook", "aisoc-soc-playbooks", "review",
  "addyosmani/git-workflow-and-versioning", "gstack-ship", "land-and-deploy", "hallmark", "impeccable", "taste-skill",
  "ecc/frontend-design-direction", "ecc/database-migrations", "ecc/market-research", "ecc/competitive-platform-analysis",
  "addyosmani/code-simplification", "addyosmani/ci-cd-and-automation", "addyosmani/documentation-and-adrs",
  "agent-research/citation-management", "agent-research/figure-generation", "anthropics/xlsx", "anthropics/canvas-design",
  "ui-ux-pro-max/banner-design", "gstack/design-motion", "gstack/diagram", "pstack/unslop",
]);

const HOOK_SKILL_PROTO = {
  get slugWords(): Set<string> {
    const self = this as unknown as { _swStr: string; _swCache?: Set<string> };
    return (self._swCache ??= self._swStr ? new Set(self._swStr.split(" ")) : new Set());
  },
  set slugWords(v: Set<string>) {
    (this as unknown as { _swCache?: Set<string> })._swCache = v;
  },
  get words(): Set<string> {
    const self = this as unknown as { _wStr: string; _wCache?: Set<string> };
    return (self._wCache ??= self._wStr ? new Set(self._wStr.split(" ")) : new Set());
  },
  set words(v: Set<string>) {
    (this as unknown as { _wCache?: Set<string> })._wCache = v;
  },
};

function makeHookSkill(
  slug: string,
  source: string,
  shortDesc: string,
  swStr: string,
  wStr: string,
  flags: number,
  wordsCount: number,
): Skill {
  const obj = Object.create(HOOK_SKILL_PROTO) as Skill & { _swStr: string; _wStr: string };
  obj.slug = slug;
  obj.source = source;
  obj.root = "";
  obj.main = "SKILL.md";
  obj.description = shortDesc;
  obj.lines = 0;
  obj.preferred = (flags & 1) !== 0;
  obj.explicit = (flags & 2) !== 0;
  obj._swStr = swStr;
  obj._wStr = wStr;
  obj._slugWordsPadded = swStr ? ` ${swStr} ` : " ";
  obj._wordsPadded = wStr ? ` ${wStr} ` : " ";
  obj._wordsCount = wordsCount;
  return obj;
}

function resolveHookCachePath(cachePath: string | null): string | null {
  return cachePath ? join(dirname(cachePath), "hook-cache.json") : null;
}

function resetCatalogState() {
  skills.clear();
  taken.clear();
  canonicalAliases.clear();
  skillBaseKey.clear();
  refs.clear();
  refsLoadedFromCache = false;
  missing.length = 0;
  warnings.length = 0;
  cachedSkillDf = null;
  cachedAasStats = null;
}

function isSafeRelCachePath(p: string, allowEmpty = false): boolean {
  if (!p) return allowEmpty;
  if (isAbsolute(p) || /[\0]/.test(p) || /^[A-Za-z]:/.test(p)) return false;
  return !p.split(/[\\/]/).some((seg) => seg === ".." || ENV_NAME.test(seg));
}

function tryHydrateHookCache(hookCachePath: string): boolean {
  try {
    if (!existsSync(hookCachePath)) return false;
    const raw = JSON.parse(readFileSync(hookCachePath, "utf8")) as Partial<HookCachePayload>;
    if (
      !raw ||
      raw.version !== CACHE_VERSION ||
      raw.packsRoot !== PACKS_ROOT ||
      raw.packsStat !== packsStatNow ||
      raw.rootDirCount !== rootDirs.length ||
      raw.aasPart !== currentAasPart ||
      !Array.isArray(raw.packChecks) ||
      !Array.isArray(raw.skills) ||
      !Array.isArray(raw.dupAliases) ||
      !raw.packCategories || typeof raw.packCategories !== "object" || Array.isArray(raw.packCategories)
    ) {
      return false;
    }
    if (!hookPackChecksValid(raw.packChecks)) return false;

    for (let i = 0; i < raw.skills.length; i++) {
      const t = raw.skills[i];
      if (
        !Array.isArray(t) || t.length < 7 ||
        typeof t[0] !== "string" || !t[0] ||
        typeof t[1] !== "string" || !t[1] ||
        typeof t[2] !== "string" ||
        typeof t[3] !== "string" ||
        typeof t[4] !== "string" ||
        typeof t[5] !== "number" || !Number.isInteger(t[5]) || t[5] < 0 ||
        typeof t[6] !== "number" || !Number.isInteger(t[6]) || t[6] < 0
      ) {
        resetCatalogState();
        return false;
      }
      const [slug, source, shortDesc, swStr, wStr, flags, wordsCount] = t;
      taken.add(slug.toLowerCase());
      // Hook-only entries carry no filesystem paths so they can never be used to read files.
      skills.set(slug, makeHookSkill(slug, source, shortDesc, swStr, wStr, flags, wordsCount));
    }
    for (const pair of raw.dupAliases) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || !Array.isArray(pair[1]) || !pair[1].every((s) => typeof s === "string")) {
        resetCatalogState();
        return false;
      }
      canonicalAliases.set(pair[0], pair[1]);
    }
    for (const [name, cats] of Object.entries(raw.packCategories)) {
      if (Array.isArray(cats) && cats.every((c) => typeof c === "string")) {
        packMeta.set(name, { name, folder: "", roots: [], preferred: [], alias: {}, exclude: [], groups: {}, files: [], explicitOnly: [], recursive: false, categories: cats, fileAliases: {} });
      }
    }
    refsLoadedFromCache = true;
    if (raw.skillDf !== undefined) {
      if (!raw.skillDf || typeof raw.skillDf !== "object" || Array.isArray(raw.skillDf)) {
        resetCatalogState();
        return false;
      }
      for (const v of Object.values(raw.skillDf)) {
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
          resetCatalogState();
          return false;
        }
      }
      if (typeof raw.skillAvgWords === "number" && Number.isFinite(raw.skillAvgWords)) {
        cachedSkillDf = { df: raw.skillDf, average: raw.skillAvgWords, packCount: raw.skills.length };
      }
    }
    // Stub AAS stats so hook-only routing never parses the multi-MB skills_index.json.
    cachedAasStats = { count: 0, rare: Object.create(null), keyWords: null, keyWordsPadded: " ", problem: "" };
    return true;
  } catch {
    resetCatalogState();
    return false;
  }
}

function tryHydrateCache(cachePath: string): boolean {
  try {
    if (!existsSync(cachePath)) return false;
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<CatalogCachePayload>;
    if (
      !raw ||
      raw.version !== CACHE_VERSION ||
      raw.packsRoot !== PACKS_ROOT ||
      raw.packsStat !== packsStatNow ||
      raw.rootDirCount !== rootDirs.length ||
      raw.aasPart !== currentAasPart ||
      !Array.isArray(raw.packChecks) ||
      !Array.isArray(raw.skills) ||
      !Array.isArray(raw.canonicalAliases) ||
      !Array.isArray(raw.missing) ||
      !Array.isArray(raw.warnings) ||
      !Array.isArray(raw.refs)
    ) {
      return false;
    }
    if (!packChecksStillValid(raw.packChecks)) return false;
    if (!raw.missing.every((m) => typeof m === "string") || !raw.warnings.every((w) => typeof w === "string")) {
      return false;
    }

    const realPacksRoot = realpathSync.native(PACKS_ROOT);
    const allowedPackBases: string[] = [];
    for (const p of packs) {
      const rawBase = stackFast(p.folder);
      if (!rawBase) continue;
      try {
        const realBase = realpathSync.native(rawBase);
        if (within(realPacksRoot, realBase)) allowedPackBases.push(realBase);
      } catch {
        // missing pack base
      }
    }
    for (let i = 0; i < raw.skills.length; i++) {
      const t = raw.skills[i];
      if (
        !Array.isArray(t) || t.length < 11 ||
        typeof t[0] !== "string" || !t[0] ||
        typeof t[1] !== "string" || !t[1] ||
        typeof t[2] !== "string" || !t[2] ||
        typeof t[3] !== "string" || !t[3] ||
        typeof t[4] !== "string" ||
        typeof t[5] !== "string" ||
        typeof t[6] !== "number" || !Number.isFinite(t[6]) || t[6] < 0 ||
        typeof t[7] !== "string" ||
        typeof t[8] !== "string" ||
        typeof t[9] !== "number" || !Number.isInteger(t[9]) || t[9] < 0 ||
        typeof t[10] !== "string"
      ) {
        resetCatalogState();
        return false;
      }
      const [slug, source, relRoot, main, onlyRel, desc, lines, swStr, wStr, flags, baseKey] = t;
      if (!isSafeRelCachePath(relRoot) || !isSafeRelCachePath(onlyRel, true) || !isSafeRelCachePath(main) || !main.toLowerCase().endsWith(".md")) {
        resetCatalogState();
        return false;
      }
      const realRoot = realpathSync.native(resolve(realPacksRoot, relRoot));
      if (
        realRoot === realPacksRoot ||
        !within(realPacksRoot, realRoot) ||
        !allowedPackBases.some((b) => within(b, realRoot)) ||
        ENV_NAME.test(basename(realRoot))
      ) {
        resetCatalogState();
        return false;
      }
      let realOnly: string | undefined;
      if (onlyRel) {
        realOnly = realpathSync.native(resolve(realPacksRoot, onlyRel));
        if (!within(realRoot, realOnly) || ENV_NAME.test(basename(realOnly))) {
          resetCatalogState();
          return false;
        }
      }
      taken.add(slug.toLowerCase());
      skills.set(slug, new HydratedSkill(
        slug, source, realRoot, main, realOnly, desc, lines, swStr, wStr, (flags & 1) !== 0, (flags & 2) !== 0,
      ));
      const resolvedBase = baseKey || slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
      skillBaseKey.set(slug, resolvedBase);
      const list = canonicalAliases.get(resolvedBase);
      if (list) list.push(slug);
      else canonicalAliases.set(resolvedBase, [slug]);
    }
    const booksDir = stackFast("EbookFoundation-free-programming-books");
    const realBooks = booksDir ? realpathSync.native(booksDir) : null;
    for (const entry of raw.refs) {
      if (
        !Array.isArray(entry) || entry.length !== 2 ||
        typeof entry[0] !== "string" || !entry[0] ||
        typeof entry[1] !== "string" || !entry[1] ||
        !realBooks
      ) {
        resetCatalogState();
        return false;
      }
      const realRef = realpathSync.native(entry[1]);
      if (!within(realBooks, realRef) || ENV_NAME.test(basename(realRef))) {
        resetCatalogState();
        return false;
      }
      refs.set(entry[0], realRef);
    }
    refsLoadedFromCache = true;
    missing.push(...raw.missing);
    warnings.push(...raw.warnings);
    if (raw.skillDf !== undefined) {
      if (!raw.skillDf || typeof raw.skillDf !== "object" || Array.isArray(raw.skillDf)) {
        resetCatalogState();
        return false;
      }
      for (const v of Object.values(raw.skillDf)) {
        if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
          resetCatalogState();
          return false;
        }
      }
      if (typeof raw.skillAvgWords === "number" && Number.isFinite(raw.skillAvgWords)) {
        cachedSkillDf = { df: raw.skillDf, average: raw.skillAvgWords, packCount: raw.skills.length };
      }
    }
    if (raw.aasRare && typeof raw.aasRare === "object" && !Array.isArray(raw.aasRare) && Array.isArray(raw.aasKeyWords) && typeof raw.aasCount === "number" && Number.isFinite(raw.aasCount)) {
      cachedAasStats = {
        count: raw.aasCount,
        rare: raw.aasRare,
        keyWords: null,
        keyWordsArr: raw.aasKeyWords,
        problem: typeof raw.aasProblem === "string" ? raw.aasProblem : "",
      };
    }
    return true;
  } catch {
    resetCatalogState();
    return false;
  }
}

function writeCatalogCache(cachePath: string, packChecks: CachedPackCheck[], aasStats: { count: number; rare: Record<string, number>; keyWords: Set<string>; problem: string }) {
  const tmpFile = `${cachePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  const hookCachePath = resolveHookCachePath(cachePath);
  const hookTmpFile = hookCachePath ? `${hookCachePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}` : null;
  try {
    const toRel = (p: string) => {
      const r = relative(PACKS_ROOT, p);
      return r && !r.startsWith("..") && !isAbsolute(r) ? r : p;
    };
    const skillDfObj: Record<string, number> = Object.create(null);
    let totalWords = 0;
    const skillTuples: CachedSkillTuple[] = [];
    const hookTuples: HookSkillTuple[] = [];
    for (const s of skills.values()) {
      totalWords += s.words.size;
      for (const w of s.words) skillDfObj[w] = (skillDfObj[w] ?? 0) + 1;
      const swStr = [...s.slugWords].join(" ");
      const wStr = [...s.words].join(" ");
      const flags = (s.preferred ? 1 : 0) | (s.explicit ? 2 : 0);
      const baseKey = skillBaseKey.get(s.slug) ?? s.slug.slice(s.slug.lastIndexOf("/") + 1).toLowerCase();
      skillTuples.push([s.slug, s.source, toRel(s.root), s.main, s.only ? toRel(s.only) : "", s.description, s.lines, swStr, wStr, flags, baseKey]);
      const shortDesc = s.description.length > 74 ? s.description.slice(0, 74) : s.description;
      if (s.preferred || s.source === "custom" || !s.slug.includes("/") || HOOK_HINT_SLUGS.has(s.slug)) {
        hookTuples.push([s.slug, s.source, shortDesc, swStr, wStr, flags, s.words.size]);
      }
    }
    const hookSlugSet = new Set(hookTuples.map((t) => t[0]));
    const dupAliases: [string, string[]][] = [];
    for (const [k, v] of canonicalAliases.entries()) {
      if (v.length >= 2 && v.some((slug) => hookSlugSet.has(slug))) dupAliases.push([k, v]);
    }
    const skillAvgWords = totalWords / (skills.size || 1);
    const aasKeyWords = [...aasStats.keyWords];
    const payload: CatalogCachePayload = {
      version: CACHE_VERSION,
      packsRoot: PACKS_ROOT,
      packsStat: packsStatNow,
      rootDirCount: rootDirs.length,
      packChecks,
      aasPart: currentAasPart,
      skills: skillTuples,
      canonicalAliases: [],
      missing: [...missing],
      warnings: [...warnings],
      refs: [...refs.entries()],
      skillDf: skillDfObj,
      skillAvgWords,
      aasCount: aasStats.count,
      aasRare: aasStats.rare,
      aasKeyWords,
      aasProblem: aasStats.problem,
    };
    writeFileSync(tmpFile, JSON.stringify(payload), "utf8");
    renameSync(tmpFile, cachePath);
    if (hookCachePath && hookTmpFile) {
      const packCategories: Record<string, string[]> = {};
      for (const p of packs) if (p.categories.length) packCategories[p.name] = p.categories;
      const hookPayload: HookCachePayload = {
        version: CACHE_VERSION,
        packsRoot: PACKS_ROOT,
        packsStat: packsStatNow,
        rootDirCount: rootDirs.length,
        packChecks,
        aasPart: currentAasPart,
        packCategories,
        skills: hookTuples,
        dupAliases,
        skillDf: skillDfObj,
        skillAvgWords,
      };
      writeFileSync(hookTmpFile, JSON.stringify(hookPayload), "utf8");
      renameSync(hookTmpFile, hookCachePath);
    }
  } catch {
    for (const f of [tmpFile, hookTmpFile]) {
      if (!f) continue;
      try { rmSync(f, { force: true }); } catch { /* ignore cleanup error */ }
    }
  }
}

// ---- tier 2: AAS long tail, indexed from one JSON file, lazily hydrated on cache hits ----
type AasEntry = { id: string; path: string; name: string; description: string; category: string; tags?: string[] };
let aasLoaded = false;
let aasProblem = "";

function loadAasRaw(target: Map<string, AasEntry>) {
  if (aasLoaded) return;
  aasLoaded = true;
  if (aasIndexMeta) {
    try {
      for (const e of JSON.parse(readFileSync(aasIndexMeta.file, "utf8")) as AasEntry[]) {
        if (typeof e?.id === "string" && typeof e.path === "string") Map.prototype.set.call(target, e.id, e);
      }
    } catch {
      // parser message is not logged as it can quote file content
    }
  }
  aasProblem = target.size ? "" : "AAS catalog unavailable: skills_index.json is missing or unreadable (set AAS_ROOT).";
  if (aasProblem && !warnings.includes(aasProblem)) warnings.push(aasProblem);
}

class LazyAasMap extends Map<string, AasEntry> {
  private ensure() {
    if (!aasLoaded) loadAasRaw(this);
  }
  override get size() {
    this.ensure();
    return super.size;
  }
  override get(key: string) {
    this.ensure();
    return super.get(key);
  }
  override has(key: string) {
    this.ensure();
    return super.has(key);
  }
  override set(key: string, value: AasEntry) {
    this.ensure();
    return super.set(key, value);
  }
  override delete(key: string) {
    this.ensure();
    return super.delete(key);
  }
  override clear() {
    aasLoaded = true;
    return super.clear();
  }
  override keys() {
    this.ensure();
    return super.keys();
  }
  override values() {
    this.ensure();
    return super.values();
  }
  override entries() {
    this.ensure();
    return super.entries();
  }
  override forEach(cb: (value: AasEntry, key: string, map: Map<string, AasEntry>) => void, thisArg?: unknown) {
    this.ensure();
    return super.forEach(cb, thisArg);
  }
  override [Symbol.iterator]() {
    this.ensure();
    return super[Symbol.iterator]();
  }
}

export const aas: Map<string, AasEntry> = new LazyAasMap();

function computeAasWordStats(): { count: number; rare: Record<string, number>; keyWords: Set<string>; problem: string } {
  const rare: Record<string, number> = Object.create(null);
  const keyWords = new Set<string>();
  for (const e of aas.values()) {
    for (const w of words(`${e.id} ${e.description ?? ""}`)) rare[w] = (rare[w] ?? 0) + 1;
    for (const w of words(e.id)) keyWords.add(w);
  }
  return { count: aas.size, rare, keyWords, problem: aasProblem };
}

export function getAasRareStats(): { count: number; rare: Record<string, number> } {
  if (!cachedAasStats) {
    const computed = computeAasWordStats();
    cachedAasStats = computed;
    return computed;
  }
  return { count: cachedAasStats.count, rare: cachedAasStats.rare };
}

export function hasAasKeyWord(word: string): boolean {
  if (!cachedAasStats) {
    const computed = computeAasWordStats();
    cachedAasStats = computed;
    return computed.keyWords.has(word);
  }
  if (cachedAasStats.keyWords) return cachedAasStats.keyWords.has(word);
  const padded = (cachedAasStats.keyWordsPadded ??= ` ${(cachedAasStats.keyWordsArr ?? []).join(" ")} `);
  return padded.includes(` ${word} `);
}

export function getAasWordStats(): { count: number; rare: Record<string, number>; keyWords: Set<string> } {
  if (!cachedAasStats) {
    const computed = computeAasWordStats();
    cachedAasStats = computed;
    return computed;
  }
  if (!cachedAasStats.keyWords) {
    if (cachedAasStats.keyWordsArr) cachedAasStats.keyWords = new Set(cachedAasStats.keyWordsArr);
    else {
      const trimmed = (cachedAasStats.keyWordsPadded ?? "").trim();
      cachedAasStats.keyWords = trimmed ? new Set(trimmed.split(" ")) : new Set();
    }
  }
  return { count: cachedAasStats.count, rare: cachedAasStats.rare, keyWords: cachedAasStats.keyWords };
}

// Hydrate from deterministic disk cache or scan disk + write cache atomically.
const cachePath = resolveCachePath();
const hookCachePath = resolveHookCachePath(cachePath);
const hookOnlyMode = process.env.ASTRAL_HOOK_ONLY === "1";
cacheFileUsed = cachePath;
if (hookOnlyMode && hookCachePath && tryHydrateHookCache(hookCachePath)) {
  cacheHit = true;
} else {
  ensurePacksLoaded();
  if (cachePath && tryHydrateCache(cachePath)) {
    cacheHit = true;
    aasProblem = (cachedAasStats as { problem: string } | null)?.problem ?? "";
    if (!refsLoadedFromCache) loadRefsFromDisk();
  } else {
    packs.forEach(loadPack);
    loadRefsFromDisk();
    const aasStats = computeAasWordStats();
    cachedAasStats = aasStats;
    if (cachePath) writeCatalogCache(cachePath, computePackChecks(), aasStats);
  }
}

/** Bumped whenever the set of skills changes, so that anything derived from it can be rebuilt. */
export let version = 0;
let customStamp = "";
export const hasCustomSkills = () => customStamp.length > 0;

/** Re-reads custom/ (and CUSTOM_SKILLS_ROOT) when a skill there was added, removed or edited. */
export function refresh() {
  const found: [string, string][] = [];
  let stamp = "";
  for (const custom of [join(PACKS_ROOT, "custom"), process.env.CUSTOM_SKILLS_ROOT]) {
    if (!custom) continue;
    let realCustom: string;
    try {
      realCustom = realpathSync.native(custom);
    } catch {
      continue;
    }
    for (const e of dirents(realCustom)) {
      const dir = join(realCustom, e.name);
      try {
        const realDir = realpathSync.native(dir);
        if (realDir === realCustom || !within(realCustom, realDir) || ENV_NAME.test(basename(realDir))) continue;
        const skillFile = join(realDir, "SKILL.md");
        const st = lstatSync(skillFile);
        if (!st.isFile() && !st.isSymbolicLink()) continue;
        const realFile = st.isSymbolicLink() ? realpathSync.native(skillFile) : skillFile;
        if (!within(realDir, realFile) || ENV_NAME.test(basename(realFile))) continue;
        const file = statSync(realFile);
        stamp += `${realDir}|${file.mtimeMs}|${file.size}\n`;
        found.push([e.name, realDir]);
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
    const baseKey = skillBaseKey.get(s.slug);
    if (baseKey) {
      skillBaseKey.delete(s.slug);
      const list = canonicalAliases.get(baseKey);
      if (list) {
        const next = list.filter((x) => x !== s.slug);
        if (next.length) canonicalAliases.set(baseKey, next);
        else canonicalAliases.delete(baseKey);
      }
    }
  }
  for (const [name, dir] of found) add(name, "custom", dir, { preferred: true });
  version++;
}
refresh();

/** The index is untrusted: the folder comes from its path field and must stay inside <AAS_ROOT>/skills. */
function aasSkill(id: string): Skill {
  const entry = aas.get(id);
  if (aasProblem) throw new Error(aasProblem);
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
  const count = aas.size;
  if (aasProblem || count === 0) throw new Error(aasProblem || "AAS catalog unavailable.");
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
/** Splits a path into the skill it names and the rest. Supports bare, <pack>/<name>, and multi-segment <pack>/<sub/path> slugs. */
function locate(parts: string[]) {
  if (parts[0] === "aas" && parts.length > 1) return { skill: aasSkill(parts[1]!), rest: parts.slice(2) };
  for (let i = parts.length; i >= 1; i--) {
    const hit = skills.get(parts.slice(0, i).join("/"));
    if (hit) return { skill: hit, rest: parts.slice(i) };
  }
  return { skill: undefined, rest: parts.slice(1) };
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
