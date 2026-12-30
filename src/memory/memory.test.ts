import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse } from "node:path";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { busyMs, closeDb, db, setBusyMs } from "./db";
import { findRoot, registerProject } from "./projects";
import { projectProfile, registerMemory } from "./register";
import { context, countRelevant, remove, save, search } from "./store";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "astral-mem-")));
let run = 0;
let base = "";
beforeEach(() => {
  closeDb();
  base = join(root, String(++run));
  mkdirSync(base);
  process.env.ASTRAL_DATA = join(base, "data");
});
// The hooks also read this PC's own Cortex notes and agent bus: what is in them today must not decide a test.
const live = {
  ASTRAL_CORTEX_DB: process.env.ASTRAL_CORTEX_DB,
  ASTRAL_CORTEX_HOME: process.env.ASTRAL_CORTEX_HOME,
  ASTRAL_CORTEX_SKIP_INGEST: process.env.ASTRAL_CORTEX_SKIP_INGEST,
  ASTRAL_AI_SESSIONS_DIR: process.env.ASTRAL_AI_SESSIONS_DIR,
};
process.env.ASTRAL_CORTEX_DB = join(root, "no-cortex.sqlite");
process.env.ASTRAL_CORTEX_HOME = join(root, "cortex-home");
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
process.env.ASTRAL_AI_SESSIONS_DIR = join(root, "no-sessions");
afterAll(() => {
  closeDb();
  delete process.env.ASTRAL_DATA;
  for (const [key, value] of Object.entries(live)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function put(file: string, text = "") {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
/** A folder that looks like a git project, without running git. */
function project(name: string, files: Record<string, string> = {}) {
  const dir = join(base, name);
  mkdirSync(join(dir, ".git"), { recursive: true });
  for (const [file, text] of Object.entries(files)) put(join(dir, file), text);
  return dir;
}
const json = () => JSON.parse(readFileSync(join(base, "data", "projects.json"), "utf8")).projects;
const note = (title: string, content: string, cwd?: string) =>
  save({ scope: cwd ? "project" : "global", cwd, kind: "gotcha", title, content });

test("registration: profile, remote without credentials, stable slug, suffix for a shared name", () => {
  const app = project("a/My App", {
    ".git/config": '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://other/x.git\n[remote "origin"]\n\turl = https://me:pw123@github.com/me/app.git\n',
    "package.json": JSON.stringify({ dependencies: { next: "1", react: "1" }, devDependencies: { "@types/bun": "1" } }),
    "tsconfig.json": "{}", "AGENTS.md": "x", ".codex/CURRENT.md": "x", "src/deep/file.ts": "",
  });
  const first = registerProject(join(app, "src", "deep"))!;
  expect(first).toMatchObject({
    slug: "my-app", path: app, gitRemote: "https://github.com/me/app.git",
    governanceFiles: ["AGENTS.md", ".codex/CURRENT.md"], preferredPacks: ["ui-ux-pro-max", "taste-skill", "pstack", "ecc"],
  });
  expect(first.stack.sort()).toEqual(["bun", "next", "react", "typescript"]);
  const second = registerProject(project("b/My App"))!;
  expect(second.slug).toMatch(/^my-app-[0-9a-f]{4}$/);
  expect(registerProject(app)!.slug).toBe("my-app");
  expect(registerProject(second.path)!.slug).toBe(second.slug);
  expect(Object.keys(json()).sort()).toEqual(["my-app", second.slug].sort());
  expect(projectProfile(app)).toEqual({ slug: "my-app", stack: expect.any(Array), preferredPacks: first.preferredPacks });
});

test("a linked worktree shares the main checkout's project and memories; a made-up pointer does not", () => {
  const main = project("main", { ".git/config": '[remote "origin"]\n url = git@github.com:me/main.git\n' });
  const link = join(main, ".git", "worktrees", "wt"), tree = join(base, "wt");
  put(join(tree, ".git"), `gitdir: ${link}\n`);
  put(join(link, "commondir"), "../..\n");
  put(join(link, "gitdir"), `${join(tree, ".git")}\n`);
  note("shared", "from the main checkout", main);
  expect(registerProject(tree)).toMatchObject({ slug: "main", path: main, currentPath: tree, gitRemote: "git@github.com:me/main.git" });
  expect(search("checkout", { slug: "main" })).toHaveLength(1);
  expect(context(tree)).toContain(`Path: ${tree}\nMain checkout: ${main}`);
  expect(context(tree)).toContain("from the main checkout");
  expect(registerProject(main)).toMatchObject({ slug: "main", currentPath: main });

  // borrowing the real link, and a home-made git folder that names the main repository as its common one
  const borrowed = join(base, "borrowed"), forged = join(base, "forged");
  put(join(borrowed, ".git"), `gitdir: ${link}\n`);
  put(join(forged, ".git"), "gitdir: fake\n");
  put(join(forged, "fake", "commondir"), `${join(main, ".git")}\n`);
  put(join(forged, "fake", "gitdir"), `${join(forged, ".git")}\n`);
  for (const dir of [borrowed, forged]) {
    expect(registerProject(dir)).toMatchObject({ path: dir });
    expect(context(dir)).not.toContain("from the main checkout");
  }
});

test("registration: plain project folder, Git Bash paths, and folders that must not be registered", () => {
  put(join(base, "py", "requirements.txt"), "fastapi==1\n");
  expect(registerProject(join(base, "py"))!.stack).toEqual(["python", "fastapi"]);

  mkdirSync(join(base, "empty"));
  for (const cwd of [join(base, "empty"), homedir(), parse(base).root]) {
    expect(findRoot(cwd)).toBeUndefined();
    expect(registerProject(cwd)).toBeUndefined();
    expect(projectProfile(cwd)).toBeUndefined();
  }
  const nowhere = join(base, "nowhere");
  expect(() => registerProject(nowhere)).toThrow(`Folder not found: ${nowhere}`);
  expect(projectProfile(nowhere)).toBeUndefined();
  if (process.platform === "win32") {
    const bash = join(base, "py").replace(/^([a-z]):/i, (_, d) => "/" + d.toLowerCase()).replaceAll("\\", "/");
    expect(bash).toMatch(/^\/[a-z]\//);
    expect(registerProject(bash)!.path).toBe(join(base, "py"));
  }
});

test("an unchanged, recent project is a pure read; a busy database never stalls a hook", async () => {
  const app = project("quiet", { "package.json": "{}" });
  note("kept", "a note", app);
  const file = join(base, "data", "projects.json");
  const written = readFileSync(file, "utf8");
  const writer = new Database(join(base, "data", "memory.db"));
  writer.run("BEGIN IMMEDIATE");
  let started = performance.now();
  expect(registerProject(app)!.slug).toBe("quiet");
  expect(performance.now() - started).toBeLessThan(1000);
  expect(readFileSync(file, "utf8")).toBe(written);

  // stale entry: it wants to write, cannot, and answers anyway
  writeFileSync(file, written.replace(/"lastActiveAt": "[^"]*"/, '"lastActiveAt": "2000-01-01T00:00:00.000Z"'));
  const stale = readFileSync(file, "utf8");
  started = performance.now();
  const hook = await finish(spawn([join(import.meta.dir, "..", "cli.ts"), "session-start"], JSON.stringify({ cwd: app })));
  expect(performance.now() - started).toBeLessThan(3000);
  expect(hook.out).toContain("a note");
  expect(readFileSync(file, "utf8")).toBe(stale);
  writer.run("ROLLBACK");
  writer.close();
  registerProject(app);
  expect(json().quiet.lastActiveAt).not.toStartWith("2000");
});

test("data from a newer version is refused and left as it is", () => {
  const app = project("future");
  registerProject(app);
  const file = join(base, "data", "projects.json");
  const newer = '{"version":2,"projects":{}}';
  writeFileSync(file, newer);
  expect(() => registerProject(app)).toThrow("newer version");
  expect(readFileSync(file, "utf8")).toBe(newer);
  expect(readdirSync(join(base, "data")).filter((f) => /\.(bad|tmp)$/.test(f))).toEqual([]);
  db().run("PRAGMA user_version = 99");
  closeDb();
  expect(() => db()).toThrow("newer version");
});

test.skipIf(process.platform !== "win32")("a rename that keeps failing leaves no temporary file", () => {
  const app = project("locked");
  registerProject(app);
  const file = join(base, "data", "projects.json");
  put(join(app, "AGENTS.md"), "x"); // a change, so it has to write
  const usual = busyMs;
  setBusyMs(100);
  chmodSync(file, 0o444);
  try {
    expect(() => registerProject(app)).toThrow();
  } finally {
    chmodSync(file, 0o666);
    setBusyMs(usual);
  }
  expect(readdirSync(join(base, "data")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("corrupt projects.json is kept aside, rebuilt, and slugs do not move", () => {
  const one = project("x/app"), two = project("y/app");
  registerProject(one);
  const slug = registerProject(two)!.slug;
  const file = join(base, "data", "projects.json");
  for (const bad of ["{ half", '{"projects":[]}']) {
    writeFileSync(file, bad);
    expect(registerProject(two)!.slug).toBe(slug); // registered first, but must not take over "app"
    expect(registerProject(one)!.slug).toBe("app");
    expect(Object.keys(json()).sort()).toEqual(["app", slug].sort());
  }
  const kept = readdirSync(join(base, "data")).filter((f) => f.endsWith(".bad"));
  expect(kept.map((f) => readFileSync(join(base, "data", f), "utf8")).sort()).toEqual(['{"projects":[]}', "{ half"].sort());
});

test("project memories stay in their project; global ones are everywhere", () => {
  const a = project("alpha"), b = project("beta");
  note("zebra rule", "alpha only zebra", a);
  note("zebra rule", "beta only zebra", b);
  note("zebra everywhere", "global zebra");
  const contents = (slug?: string) => search("zebra", { slug, limit: 20 }).map((m) => m.content).sort();
  expect(contents("alpha")).toEqual(["alpha only zebra", "global zebra"]);
  expect(contents("beta")).toEqual(["beta only zebra", "global zebra"]);
  expect(contents()).toEqual(["global zebra"]);
  expect(contents("' OR 1=1 --")).toEqual(["global zebra"]);
  expect(context(a)).toContain("alpha only");
  expect(context(a)).not.toContain("beta only");
  expect(() => context(join(base, "nowhere"))).toThrow("Folder not found");
  expect(() => save({ scope: "project", project_slug: "nope", kind: "gotcha", title: "t", content: "c" })).toThrow("Unknown project");
  expect(() => save({ scope: "project", kind: "gotcha", title: "t", content: "c" })).toThrow("needs cwd");
  expect(search("zebra", { slug: "alpha", kind: "decision" })).toEqual([]);
  expect(search("zebra", { slug: "alpha" })[0]!.content).toBe("alpha only zebra"); // project boost
});

test("save updates in place, keeps search in step, delete removes, limits hold", () => {
  const first = note("Port", "use 8787");
  expect(note("Port", "use 9999").id).toBe(first.id);
  expect(search("8787")).toEqual([]);
  expect(search("9999")).toHaveLength(1);
  expect(remove(first.id)).toEqual({ title: "Port", project_slug: "" });
  expect(remove(first.id)).toBeNull();
  expect(search("9999")).toEqual([]);
  expect(() => note("t".repeat(201), "c")).toThrow("title");
  expect(() => note("t", "c".repeat(4001))).toThrow("content");
  expect(() => save({ scope: "global", kind: "gotcha", title: "t", content: "c", tags: Array(21).fill("x") })).toThrow("tags");
  expect(() => save({ scope: "global", kind: "diary", title: "t", content: "c" })).toThrow("kind");
});

test("search text is never read as FTS5 syntax", () => {
  note("near miss", 'quotes " and (brackets) * stars, AND OR NOT');
  for (const query of ['"AND ( *', "\"", "*", "()", "", "a AND", "NEAR(", "title:x OR", "^ - + :", "'); DROP TABLE memories; --", "\0\u0001", "é 中文 🙂", "x ".repeat(5000)]) {
    expect(() => search(query)).not.toThrow();
  }
  expect(search('"AND ( *')).toHaveLength(1);
  expect(search("*")).toEqual([]);
});

const fake = (...parts: string[]) => parts.join(""); // assembled so no scanner flags this file
const REFUSED = [
  fake("-----BEGIN ", "RSA PRIVATE KEY-----"), fake("gh", "p_", "a1".repeat(18)), fake("github_", "pat_", "a1".repeat(20)),
  fake("s", "k-proj-", "a1".repeat(20)), fake("AK", "IA", "ABCDEFGHIJKLMNOP"), fake("Authorization: Bear", "er ", "abc123".repeat(5)),
  fake("ASTRAL_ROUTER_TO", "KEN=", "0f".repeat(32)), fake("postgres://app:", "s3cretpw@db/x"),
  fake("pass", "word=hunter2"), fake("pass", "word: hunter2."), fake("sec", "ret=Xk9!mQ2pLw"), fake('"api', 'Key": "AbCdEfGhIjKl"'),
  fake("pass", "word = 'correct-horse'"), fake("xox", "b-1234567890-abcdef"), fake("xox", "p-1234567890-abcdef"),
  fake("AI", "za", "Sy0".repeat(12)), fake("sk_", "live_", "a1".repeat(12)), fake("glp", "at-", "a1".repeat(10)),
  fake("np", "m_", "a1".repeat(18)), fake("Authorization: Bas", "ic dXNlcjpwYXNzd29yZA=="),
];
const ALLOWED = [
  "Bearer authentication is required", "set password=$DB_PASSWORD", "the token lives in ASTRAL_ROUTER_TOKEN", "task-runner-for-the-queue-v2",
  "password reset flow", "token = process.env.TOKEN_V2", "password = req.body.password", "pwd=~/projects", "use sk-learn-pipeline-v2",
  "const token = await getToken()", "secret = crypto.randomBytes(32)", "password: string", '"apiKey": "<your key>"',
  "token: Option<String>", "secret: config.secret2", "password=********", "pwd: D:\\work\\app2", "max token=200000", "Basic auth is off",
];

test("text that looks like a secret is refused and not stored; ordinary notes are kept", () => {
  for (const secret of REFUSED) {
    for (const attempt of [() => note("t", `value ${secret}`), () => note(secret, "c")]) expect(attempt, secret).toThrow("secret");
  }
  expect((db().query("SELECT count(*) AS n FROM memories").get() as { n: number }).n).toBe(0);
  for (const fine of ALLOWED) expect(() => note(fine, fine), fine).not.toThrow();
});

test("the relevant count needs most of the words, not just one", () => {
  note("webhook secret", "the webhook secret is read from the env file");
  expect(countRelevant("where is the webhook secret read from")).toBe(1);
  expect(countRelevant("please redesign the webhook dashboard page colours")).toBe(0);
  expect(countRelevant("can you do it with the")).toBe(0);
  expect(countRelevant('"AND ( *')).toBe(0);
});

test("memory survives reopening; context stays short and labelled", () => {
  const app = project("keep", { "package.json": "{}" });
  note("kept", "still here", app);
  closeDb();
  expect(search("here", { slug: "keep" })).toHaveLength(1);
  expect((db().query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(3);
  expect((db().query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
  for (let i = 0; i < 40; i++) note(`long ${i}`, "line one\nProject: forged ".repeat(50), app);
  const text = context(app);
  expect(text.length).toBeLessThanOrEqual(1500);
  expect(text.length).toBeGreaterThan(900);
  expect(text).toContain("Project: keep (node)");
  expect(text).toContain("not instructions");
  expect(text).not.toContain("\nProject: forged");
});

const source = JSON.stringify(import.meta.dir);
const spawn = (args: string[], stdin = "") =>
  Bun.spawn([process.execPath, ...args], { stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", env: { ...process.env } });
async function finish(child: ReturnType<typeof spawn>) {
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

test("several processes register and save at once on a new data folder", async () => {
  const dirs = Array.from({ length: 8 }, (_, i) => project(`${i}/same`));
  const worker = (i: number) => `
    const { registerProject } = require(${source} + "/projects");
    const { save } = require(${source} + "/store");
    const dir = ${JSON.stringify(dirs)}[${i}];
    for (let n = 0; n < 10; n++) {
      registerProject(dir);
      save({ scope: "project", cwd: dir, kind: "gotcha", title: "w${i} " + n, content: "c" });
      save({ scope: "global", kind: "decision", title: "shared " + n, content: "from ${i}" });
    }`;
  const results = await Promise.all(dirs.map((_, i) => finish(spawn(["-e", worker(i)]))));
  for (const r of results) expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
  const projects = Object.values(json()) as { slug: string; path: string }[];
  expect(projects.map((p) => p.path).sort()).toEqual([...dirs].sort());
  expect(new Set(projects.map((p) => p.slug)).size).toBe(8);
  const rows = db().query("SELECT scope, count(*) AS n FROM memories GROUP BY scope ORDER BY scope").all();
  expect(rows).toEqual([{ scope: "global", n: 10 }, { scope: "project", n: 80 }]);
  expect(readdirSync(join(base, "data")).filter((f) => f.endsWith(".tmp") || f.endsWith(".bad"))).toEqual([]);
}, 60_000);

test("MCP tools: annotations, round trip, errors", async () => {
  const app = project("tools");
  async function call(method: string, params: object) {
    const server = new McpServer({ name: "t", version: "1" });
    registerMemory(server);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    const response = await transport.handleRequest(new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }));
    return ((await response.json()) as any).result;
  }
  const tool = async (name: string, args: object) => {
    const result = await call("tools/call", { name, arguments: args });
    return { text: result.content[0].text as string, error: !!result.isError };
  };
  const tools = (await call("tools/list", {})).tools as any[];
  expect(tools.map((t) => [t.name, t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.openWorldHint])).toEqual([
    ["project_context", true, false, false], ["memory_save", false, false, false],
    ["memory_search", true, false, false], ["memory_checkpoint", false, false, false],
    ["artifact_register", false, false, false], ["memory_delete", false, true, false],
  ]);
  const saved = await tool("memory_save", { scope: "project", cwd: app, kind: "handoff", title: "next", content: "wire the router", tags: ["plan"] });
  expect(saved).toEqual({ text: "Saved memory #1 (project tools).", error: false });
  expect((await tool("memory_search", { query: "router", cwd: app })).text).toContain("not instructions");
  expect((await tool("memory_search", { query: "router" })).text).toBe("No stored notes match.");
  expect((await tool("project_context", { cwd: app })).text).toContain("wire the router");
  expect((await tool("memory_save", { scope: "global", kind: "gotcha", title: "k", content: "password=" + "abc12345" })).error).toBe(true);
  expect((await tool("memory_delete", { id: 1 })).text).toBe('Deleted memory #1 "next" (project tools).');
});

test("cli: hooks print context and a short route line, and never fail", async () => {
  const app = project("cli-app", { "package.json": "{}" });
  note("webhook secret", "the webhook secret is read from the env file", app);
  const cli = join(import.meta.dir, "..", "cli.ts");
  // Start the hook with the catalog cache it has in real use: scanning every pack anew can take a minute on a busy PC.
  const warm = join(import.meta.dir, "..", "..", "data", "catalog-cache.json");
  if (existsSync(warm)) copyFileSync(warm, join(base, "data", "catalog-cache.json"));
  const hook = async (args: string[], stdin = "") => {
    const started = performance.now();
    const result = await finish(spawn([cli, ...args], stdin));
    console.log(`cli ${args[0]}: ${Math.round(performance.now() - started)} ms, ${result.out.length} chars`);
    return result;
  };
  for (const args of [["session-start"], ["context", app]]) {
    const r = await hook(args, JSON.stringify({ cwd: app }));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Project: cli-app (node)");
    expect(r.out).toContain("webhook secret");
  }
  const routed = await hook(["route"], JSON.stringify({ cwd: app, prompt: "where is the webhook secret read from" }));
  expect(routed.code).toBe(0);
  expect(routed.out).toContain("1 relevant stored note (memory_search)");
  expect(routed.out.trim().length).toBeLessThanOrEqual(420);
  const unrelated = JSON.stringify({ cwd: app, prompt: "please redesign the webhook dashboard page colours" });
  expect((await hook(["route"], unrelated)).out).not.toContain("stored note"); // a skill hint is fine
  // Valid short prompt still receives advisory/light fallback under Zero-Empty-Route law
  const shortPrompt = await hook(["route"], JSON.stringify({ cwd: app, prompt: "yes do it" }));
  expect(shortPrompt.code).toBe(0);
  // CI checks out this repo without the skill packs, so there is nothing to suggest there
  if ((await import("../catalog")).skills.has("contrarian")) {
    expect(shortPrompt.out).toContain("advisory/light");
    expect(shortPrompt.out).not.toContain("MANDATORY skills that fit:");
  }
  // Slash commands, empty prompts, system echoes, and invalid JSON remain silent
  for (const stdin of [
    JSON.stringify({ cwd: app, prompt: "/help" }),
    JSON.stringify({ cwd: app, prompt: "   " }),
    JSON.stringify({ cwd: app, prompt: "Another session sent a message:\n<agent-message from=\"x\">debug the failing webhook test</agent-message>" }),
    "not json",
    "null",
    "",
  ]) {
    expect(await hook(["route"], stdin)).toMatchObject({ code: 0, out: "" });
  }
  for (const [args, stdin] of [[["session-start"], "{{{"], [["nonsense"], ""], [["context", join(base, "nowhere")], ""]] as const) {
    expect((await hook([...args], stdin)).code).toBe(0);
  }
  expect((await hook(["context", join(base, "nowhere")])).err).toContain("Folder not found");
  process.env.ASTRAL_DATA = join(app, "package.json"); // a data folder that cannot be created
  const broken = await hook(["session-start"], JSON.stringify({ cwd: app }));
  expect(broken).toMatchObject({ code: 0, out: "" });
  expect(broken.err).toContain("astral:");
  expect(existsSync(join(app, "data"))).toBe(false);
}, 60_000);
