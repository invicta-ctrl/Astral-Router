// Project detection and data/projects.json. Reads files only: no processes are spawned.
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { busyMs, dataDir, db } from "./db";

export type Project = {
  slug: string;
  /** path is the main checkout, which identifies the project; currentPath differs inside a linked worktree. */
  path: string; currentPath: string;
  gitRemote?: string; stack: string[]; governanceFiles: string[]; preferredPacks: string[]; lastActiveAt: string;
};

const FORMAT = 1;
const FRESH_MS = 10 * 60_000;
const MARKERS = ["package.json", "pyproject.toml", "requirements.txt", "Cargo.toml", "go.mod", "tsconfig.json"];
const GOVERNANCE = ["AGENTS.md", "CLAUDE.md", ".codex/CURRENT.md", "README.md"];
const DEPENDENCIES: Record<string, string> = {
  react: "react", next: "next", vue: "vue", nuxt: "nuxt", svelte: "svelte", "@angular/core": "angular",
  "react-native": "react-native", expo: "expo", electron: "electron", tailwindcss: "tailwind", vite: "vite",
  express: "express", fastify: "fastify", hono: "hono", "@nestjs/core": "nestjs", prisma: "prisma",
  wrangler: "cloudflare", typescript: "typescript", "@modelcontextprotocol/server": "mcp", "@modelcontextprotocol/sdk": "mcp",
};
// stack name -> skill sources worth boosting
const PACKS: [string[], string[]][] = [
  [["react", "next", "vue", "nuxt", "svelte", "angular", "react-native", "expo", "tailwind"], ["ui-ux-pro-max", "taste-skill"]],
  [["react", "next"], ["pstack"]],
  [["bun", "node", "express", "fastify", "hono", "nestjs", "cloudflare"], ["ecc"]],
  [["mcp"], ["anthropics"]],
  [["python", "rust", "go"], ["superpowers"]],
];

const fold = (path: string) => (process.platform === "win32" ? path.toLowerCase() : path);
/** Never a drive root or the home folder. */
const allowed = (dir: string) => dirname(dir) !== dir && fold(dir) !== fold(realpathSync.native(homedir()));

function read(file: string) {
  try {
    return statSync(file).size > 1_000_000 ? "" : readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  }
}

/** The git root above cwd, else cwd itself if it has a known project file. Throws when cwd is not a folder. */
export function findRoot(cwd: string) {
  // Git Bash writes D:\x as /d/x
  const given = process.platform === "win32" ? cwd.replace(/^\/([a-z])(\/|$)/i, "$1:/") : cwd;
  let start: string;
  try {
    start = realpathSync.native(resolve(given));
    if (!statSync(start).isDirectory()) throw new Error();
  } catch {
    throw new Error(`Folder not found: ${cwd}`);
  }
  for (let dir = start; allowed(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
  }
  return allowed(start) && MARKERS.some((m) => existsSync(join(start, m))) ? start : undefined;
}

function gitDirs(root: string) {
  let dir = join(root, ".git");
  let common = dir;
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(read(dir))?.[1]; // worktree or submodule: .git is a file
  if (pointer) {
    dir = resolve(root, pointer);
    const shared = read(join(dir, "commondir")).trim();
    common = shared ? resolve(dir, shared) : dir;
  }
  return { dir, common };
}

/** A linked worktree belongs to its main checkout. Both links must agree, so a made-up .git file cannot claim another project. */
function mainCheckout(root: string, { dir, common }: { dir: string; common: string }) {
  try {
    if (dir !== common && basename(common) === ".git" && fold(dirname(dir)) === fold(join(common, "worktrees")) &&
      fold(realpathSync.native(resolve(dir, read(join(dir, "gitdir")).trim()))) === fold(join(root, ".git"))) {
      const main = realpathSync.native(dirname(common));
      if (allowed(main)) return main;
    }
  } catch {
    // a broken link: the folder is its own project
  }
  return root;
}

function gitRemote(common: string) {
  const urls = new Map<string, string>();
  let remote: string | undefined;
  for (const line of read(join(common, "config")).split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) remote = /^\s*\[remote "(.*)"\]/.exec(line)?.[1];
    const url = remote && /^\s*url\s*=\s*"?([^"]*?)"?\s*$/.exec(line)?.[1];
    if (url) urls.set(remote!, url);
  }
  const url = urls.get("origin") ?? urls.values().next().value;
  // credentials can sit in the userinfo, or in a query string
  return url?.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, "$1").replace(/^[^/@:]+:[^/@]*@/, "").replace(/[?#].*$/, "");
}

function stackOf(root: string) {
  const has = (file: string) => existsSync(join(root, file));
  const found = new Set<string>();
  if (has("package.json")) {
    let pkg: any = {};
    try {
      pkg = JSON.parse(read(join(root, "package.json"))) ?? {};
    } catch {
      // unreadable package.json: keep what the other files say
    }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const bun = has("bun.lock") || has("bun.lockb") || has("bunfig.toml") || "@types/bun" in deps ||
      String(pkg.packageManager).startsWith("bun");
    found.add(bun ? "bun" : "node");
    for (const name in deps) if (Object.hasOwn(DEPENDENCIES, name)) found.add(DEPENDENCIES[name]!);
  }
  if (has("tsconfig.json")) found.add("typescript");
  if (has("pyproject.toml") || has("requirements.txt")) {
    found.add("python");
    const text = `${read(join(root, "pyproject.toml"))}\n${read(join(root, "requirements.txt"))}`;
    for (const name of ["django", "fastapi", "flask", "torch"]) {
      if (new RegExp(`(^|["'\\s])${name}\\b`, "im").test(text)) found.add(name);
    }
  }
  if (has("Cargo.toml")) found.add("rust");
  if (has("go.mod")) found.add("go");
  return [...found];
}

/** The entries in the text of projects.json; undefined when it is damaged. */
function parse(text: string): Record<string, Project> | undefined {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (data?.version > FORMAT) throw new Error("projects.json was written by a newer version of Astral Router; update this copy.");
  const projects = data?.projects;
  const sound = projects && typeof projects === "object" && !Array.isArray(projects) &&
    Object.values(projects).every((p: any) => typeof p?.path === "string");
  return sound ? projects : undefined;
}

function load(file: string): Record<string, Project> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return {};
    throw error; // locked or unreadable is not corrupt: leave it alone
  }
  const projects = parse(text);
  if (projects) return projects;
  const aside = existsSync(`${file}.bad`) ? `${file}.${Date.now()}.bad` : `${file}.bad`;
  renameSync(file, aside);
  console.error(`astral: projects.json was corrupt; kept as ${aside} and started again.`);
  return {};
}

export function writeAtomic(file: string, text: string, wait = busyMs) {
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text);
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      return renameSync(temp, file);
    } catch (error) {
      if (Date.now() >= deadline) {
        rmSync(temp, { force: true });
        throw error;
      }
      Bun.sleepSync(20); // Windows refuses while another program holds the target open
    }
  }
}

/** Pure read-only fast path for hooks: returns a fresh projects.json entry matching cwd without touching git or SQLite. */
export function lookupFreshProject(cwd: string): Project | undefined {
  try {
    const given = process.platform === "win32" ? cwd.replace(/^\/([a-z])(\/|$)/i, "$1:/") : cwd;
    const target = fold(resolve(given));
    const projects = parse(readFileSync(join(dataDir(), "projects.json"), "utf8"));
    if (!projects) return undefined;
    const now = Date.now();
    for (const entry of Object.values(projects)) {
      if (!entry || typeof entry.lastActiveAt !== "string") continue;
      const ts = Date.parse(entry.lastActiveAt);
      if (!Number.isFinite(ts) || now - ts >= FRESH_MS) continue;
      if (fold(entry.currentPath ?? "") === target || fold(entry.path) === target) return entry;
    }
  } catch {
    // missing or unreadable: fall back to registerProject()
  }
  return undefined;
}

export function registerProject(cwd: string, wait = busyMs): Project | undefined {
  const root = findRoot(cwd);
  if (!root) return undefined;
  const git = gitDirs(root);
  const main = mainCheckout(root, git);
  const stack = stackOf(root);
  const details = {
    path: main,
    currentPath: root,
    gitRemote: gitRemote(git.common),
    stack,
    governanceFiles: GOVERNANCE.filter((f) => existsSync(join(root, f))),
    preferredPacks: [...new Set(PACKS.filter(([names]) => names.some((n) => stack.includes(n))).flatMap(([, packs]) => packs))],
  };
  const d = db(wait);
  const key = fold(main);
  const file = join(dataDir(), "projects.json");
  const owned = () => (d.query("SELECT slug FROM slugs WHERE path = ?").get(key) as { slug: string } | null)?.slug;
  const now = () => new Date().toISOString();

  // Unchanged and seen lately: a pure read, with no lock and no rewrite.
  const before = owned();
  if (before) {
    try {
      const entry = parse(readFileSync(file, "utf8"))?.[before];
      if (entry && Date.now() - Date.parse(entry.lastActiveAt) < FRESH_MS &&
        JSON.stringify({ ...entry, lastActiveAt: "" }) === JSON.stringify({ slug: before, ...details, lastActiveAt: "" })) return entry;
    } catch {
      // missing or unreadable: the locked path below deals with it
    }
  }

  // The write lock of the database also serialises every writer of projects.json.
  const write = d.transaction(() => {
    const projects = load(file);
    let slug = owned();
    if (!slug) {
      const taken = (s: string) =>
        !!d.query("SELECT 1 FROM slugs WHERE slug = ?").get(s) || (Object.hasOwn(projects, s) && fold(projects[s]!.path) !== key);
      const base = basename(main).toLowerCase().replace(/[^\p{L}\p{N}._]+/gu, "-").replace(/^[-._]+|[-._]+$/g, "").slice(0, 60) || "project";
      slug = Object.keys(projects).find((s) => fold(projects[s]!.path) === key && !taken(s)) ?? base;
      for (let salt = 0; taken(slug); salt++) slug = `${base}-${Bun.hash(key + salt).toString(16).slice(0, 4)}`;
      d.query("INSERT INTO slugs (path, slug) VALUES (?, ?)").run(key, slug);
    }
    const project: Project = { slug, ...details, lastActiveAt: now() };
    projects[slug] = project;
    writeAtomic(file, JSON.stringify({ version: FORMAT, projects }, null, 2) + "\n", wait);
    return project;
  });
  try {
    return write.immediate();
  } catch (error) {
    // another process holds the lock: a project that is already known can still be used
    if (before && (error as { code?: string }).code === "SQLITE_BUSY") return { slug: before, ...details, lastActiveAt: now() };
    throw error;
  }
}

const plain = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * A project already known on this PC, by the name a remote client gives or uses in its task: its own, or its repository's.
 * Reads projects.json only: a name can never add a project or reach a folder.
 */
export function findProject(name: string | undefined, text: string): Project | undefined {
  let projects: Project[];
  try {
    projects = Object.values(parse(readFileSync(join(dataDir(), "projects.json"), "utf8")) ?? {});
  } catch {
    return undefined;
  }
  const names = projects.map((project) => ({
    project, names: [project.slug, project.gitRemote?.split(/[/:]/).at(-1)?.replace(/\.git$/, "") ?? ""].map(plain).filter(Boolean),
  }));
  const only = (found: typeof names) => (found.length === 1 ? found[0]!.project : undefined); // two that fit is a guess
  if (name) return only(names.filter((p) => p.names.includes(plain(name))));
  // In running text only a name of two words or more counts: "router" or "notes" can mean anything.
  const said = ` ${plain(text)} `;
  return only(names.filter((p) => p.names.some((n) => n.includes(" ") && said.includes(` ${n} `))));
}
