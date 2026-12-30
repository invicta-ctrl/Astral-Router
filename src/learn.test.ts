// Learning from use. Temporary data folders and invented skills; the installed packs are only read.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { run } from "../scripts/add";
import { createServer } from "../server";
import { aas, readSkill, skills, words } from "./catalog";
import {
  adjustments, forget, learnedRoute, localRoute, MAX_EVENTS, noteRead, noteSearch, partners, rebuild, rebuildIfDue, recordRead, recordRoute,
  remoteRead, remoteRoute, remoteSearch, statsText,
} from "./learn";
import { closeDb, db, MIGRATIONS } from "./memory/db";
import { registerProject } from "./memory/projects";
import { save, search } from "./memory/store";
import { route, type RouteOptions, routeText, taskWords } from "./router";

const root = mkdtempSync(join(tmpdir(), "astral-learn-"));
const before = {
  custom: process.env.CUSTOM_SKILLS_ROOT,
  data: process.env.ASTRAL_DATA,
  learning: process.env.ASTRAL_LEARNING,
  cortexHome: process.env.ASTRAL_CORTEX_HOME,
  cortexSkip: process.env.ASTRAL_CORTEX_SKIP_INGEST,
  sessions: process.env.ASTRAL_AI_SESSIONS_DIR,
};
for (const [name, about] of [
  ["zorb-widget", "Calibrate zorbflux gaskets"],
  ["plinth-gadget", "Polish zorbflux gaskets"],
  ["harvest-marmalade", "Harvest vexillum marmalade"],
]) {
  mkdirSync(join(root, "custom", name!), { recursive: true });
  writeFileSync(join(root, "custom", name!, "SKILL.md"), `---\ndescription: ${about}\n---\nsteps\n`);
}
process.env.CUSTOM_SKILLS_ROOT = join(root, "custom");
process.env.ASTRAL_CORTEX_HOME = join(root, "cortex-home");
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
process.env.ASTRAL_AI_SESSIONS_DIR = join(root, "ai-sessions");
delete process.env.ASTRAL_LEARNING;

let count = 0;
let data = "";
beforeEach(() => {
  closeDb();
  data = join(root, `data${++count}`);
  process.env.ASTRAL_DATA = data;
});
afterAll(() => {
  closeDb();
  for (const [key, value] of [
    ["CUSTOM_SKILLS_ROOT", before.custom],
    ["ASTRAL_DATA", before.data],
    ["ASTRAL_LEARNING", before.learning],
    ["ASTRAL_CORTEX_HOME", before.cortexHome],
    ["ASTRAL_CORTEX_SKIP_INGEST", before.cortexSkip],
    ["ASTRAL_AI_SESSIONS_DIR", before.sessions],
  ]) {
    if (value === undefined) delete process.env[key!];
    else process.env[key!] = value;
  }
  route("refresh the catalog"); // forgets the invented skills again
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const A = { slug: "a", stack: ["react"] }, B = { slug: "b", stack: ["react"] }, C = { slug: "c", stack: ["go"] };
const TASK = "zorbflux gaskets";
const HOUR = 3_600_000, DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 1);
/** `times` separate uses: a route for the task, then the skill is opened. */
function use(slug: string, times: number, project = A, task = TASK, at = T0) {
  for (let i = 0; i < times; i++) {
    recordRoute(taskWords(task), project, [], "hook", at - i * HOUR);
    recordRead(slug, project, [], at - i * HOUR + 1000);
  }
}
const picks = (project = A, task = TASK, now = T0 + 2000, options: RouteOptions = { limit: 2 }) =>
  route(task, { ...options, learned: adjustments(taskWords(task), project, now) }).map((s) => s.slug);
const rows = (where = "1") => db().query(`SELECT * FROM events WHERE ${where} ORDER BY id`).all() as any[];
const PLAIN = ["plinth-gadget", "zorb-widget"];

test("without data, results are exactly the same as without learning", () => {
  for (const task of ["debug flaky worker", "plan a database migration", "review this diff", "design a landing page", TASK, "zzzz qqqq"]) {
    for (const options of [{}, { limit: 7, stack: ["react"], boost: ["ecc"] }]) {
      expect(learnedRoute(task, options, A, "tool", (o) => routeText(task, o))).toBe(routeText(task, options));
    }
    db().run("DELETE FROM events"); // every task meets an empty log
  }
});

test("one use changes nothing; two reorder close candidates", () => {
  expect(picks()).toEqual(PLAIN);
  use("zorb-widget", 1);
  expect(picks()).toEqual(PLAIN);
  use("zorb-widget", 1, A, TASK, T0 - 5 * HOUR);
  expect(picks()).toEqual(["zorb-widget", "plinth-gadget"]);
  expect(picks(A, "harvest vexillum")[0]).toBe("harvest-marmalade"); // other words: no effect
  expect(picks(A, "harvest vexillum")).not.toContain("zorb-widget");
});

test("repeated use lifts a skill in that project, less elsewhere, and says so", () => {
  use("harvest-marmalade", 4);
  expect(picks(A)).toEqual(["plinth-gadget", "harvest-marmalade"]);
  expect(picks(B)).toEqual(PLAIN); // same stack
  expect(picks(C)).toEqual(PLAIN);
  const strength = (project: typeof A) => adjustments(taskWords(TASK), project, T0).get("harvest-marmalade")!.strength;
  expect(strength(A)).toBeGreaterThan(strength(B));
  expect(strength(B)).toBeGreaterThan(strength(C));
  const learned = adjustments(taskWords(TASK), A, T0);
  expect(routeText(TASK, { limit: 2, learned })).toContain("- often used in this project");
  expect(routeText(TASK, { limit: 2, learned: adjustments(taskWords(TASK), C, T0) })).not.toContain("often used");
});

test("old evidence fades", () => {
  use("harvest-marmalade", 4);
  const strength = (days: number) => adjustments(taskWords(TASK), A, T0 + days * DAY).get("harvest-marmalade")!.strength;
  expect(strength(45)).toBeLessThan(strength(0));
  expect(strength(180)).toBeLessThan(0.15);
  expect(picks(A, TASK, T0 + 180 * DAY)).toEqual(PLAIN);
});

test("capped: never first without a textual match, never past a spelled-out name", () => {
  use("harvest-marmalade", 40);
  expect(picks(A, TASK, T0, { limit: 1 })).toEqual(["plinth-gadget"]);
  expect(picks(A, TASK, T0)).toEqual(["plinth-gadget", "harvest-marmalade"]);

  const one = "use the plinth gadget on zorbflux gaskets";
  use("zorb-widget", 40, A, one, T0 - 50 * HOUR);
  expect(picks(A, one, T0, { limit: 1 })).toEqual(["plinth-gadget"]);
  expect(picks(A, one, T0)[0]).toBe("plinth-gadget");
  const both = "plinth gadget and zorb widget for zorbflux gaskets";
  use("harvest-marmalade", 40, A, both, T0 - 100 * HOUR);
  expect(picks(A, both, T0).sort()).toEqual(PLAIN);
});

test("explicit-only skills stay hidden however often they were used", () => {
  const hidden = [...skills.values()].find((s) => s.explicit)!;
  use(hidden.slug, 20);
  expect(picks(A, TASK, T0, { limit: 10 })).not.toContain(hidden.slug);
  expect(picks()).toEqual(PLAIN);
});

test("a skill offered five times and never opened loses a little, not before", () => {
  const offer = () => recordRoute(taskWords(TASK), A, ["plinth-gadget"], "hook", T0);
  for (let i = 0; i < 4; i++) offer();
  expect(picks()).toEqual(PLAIN);
  offer();
  expect(picks()).toEqual(["zorb-widget", "plinth-gadget"]);
  use("plinth-gadget", 1);
  expect(picks()).toEqual(PLAIN);
});

test("a read takes the words and project of the route within 30 minutes", () => {
  const now = T0;
  recordRoute(taskWords(TASK), A, [], "hook", now);
  recordRead("zorb-widget", A, [], now + 31 * 60_000); // too late
  recordRead("zorb-widget", B, [], now + 60_000); // another project's route does not count
  recordRead("plinth-gadget", undefined, [], now + 60_000); // no project of its own: the latest route's
  recordRead("plinth-gadget", undefined, [], now + 120_000); // the same use
  expect(rows("kind = 'read'").map((e) => [e.skills, e.project, e.words])).toEqual([
    ["zorb-widget", "a", ""], ["zorb-widget", "b", ""], ["plinth-gadget", "a", "zorbflux gasket"],
  ]);
});

async function call(local: boolean, name: string, args: object, client?: string) {
  const server = createServer({ local, client });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const response = await transport.handleRequest(new Request("http://localhost/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }));
  return ((await response.json()) as any).result.content[0].text as string;
}

test("network-wide learning works over authenticated HTTP and on this PC (where cwd names the project)", async () => {
  const dir = join(root, "My App");
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"dependencies":{"react":"1"}}');
  const app = registerProject(dir)!;
  use("harvest-marmalade", 6, { slug: app.slug, stack: app.stack }, TASK, Date.now() - HOUR);
  const events = () => rows().length;
  const n = events();
  const args = { task: TASK, limit: 2 };
  // Over authenticated HTTP, cwd is ignored (not in schema) but network-wide route + read events are recorded.
  await call(false, "route_task", { ...args, cwd: dir });
  await call(false, "read_skill", { path: "zorb-widget" });
  await call(false, "search_longtail", { query: "python" });
  expect(events()).toBe(n + 2);

  const local = await call(true, "route_task", { ...args, cwd: dir });
  expect(local).toContain("harvest-marmalade");
  expect(local).toContain("often used in this project");
  expect(events()).toBe(n + 3);
  await call(true, "read_skill", { path: "zorb-widget" });
  await call(true, "read_skill", { path: "plinth-gadget/SKILL.md" });
  expect(rows("kind = 'read' AND skills IN ('zorb-widget', 'plinth-gadget')").slice(-2).map((e) => e.project)).toEqual([app.slug, app.slug]);
  const stats = await call(true, "routing_stats", { cwd: dir });
  expect(stats).toContain(`Top skills in ${app.slug}:`);
  expect(stats).toContain("harvest-marmalade (6 uses");
});

test("remote clients do not mix: a read belongs to the route of the client that made it", async () => {
  await call(false, "route_task", { task: "zorbflux gaskets" }, "phone");
  await call(false, "route_task", { task: "vexillum marmalade" }, "laptop");
  await call(false, "read_skill", { path: "zorb-widget" }, "phone");
  await call(false, "read_skill", { path: "harvest-marmalade" }, "laptop");
  await call(false, "read_skill", { path: "plinth-gadget" }, "tablet"); // it asked for nothing
  expect(rows("kind = 'read'").map((e) => [e.skills, e.words])).toEqual([
    ["zorb-widget", "zorbflux gasket"], ["harvest-marmalade", "vexillum marmalad"], ["plinth-gadget", ""],
  ]);
});

test("two chats of one remote client: a read belongs to the route that offered the skill", async () => {
  await call(false, "route_task", { task: "zorbflux gaskets" }, "phone");
  await call(false, "route_task", { task: "vexillum marmalade" }, "phone");
  await call(false, "read_skill", { path: "zorb-widget" }, "phone");
  expect(rows("kind = 'read'").map((e) => [e.skills, e.words])).toEqual([["zorb-widget", "zorbflux gasket"]]);
});

test("a remote client's work is filed under the project it names, never under the server's own folder", async () => {
  const dir = join(root, "Quokka-Atlas");
  mkdirSync(join(dir, ".git"), { recursive: true });
  registerProject(dir);
  const own = registerProject(process.cwd())?.slug;
  await call(false, "route_task", { task: TASK }, "phone");
  await call(false, "read_skill", { path: "zorb-widget" }, "phone");
  await call(false, "route_task", { task: TASK, project: "quokka atlas" }, "phone");
  await call(false, "read_skill", { path: "plinth-gadget" }, "phone");
  await call(false, "route_task", { task: `${TASK} in Quokka Atlas` }, "phone"); // named in the task itself
  await call(false, "route_task", { task: TASK, project: "no such project" }, "phone");
  const projects = rows().map((e) => e.project);
  expect(projects).toEqual(["~remote", "~remote", "quokka-atlas", "quokka-atlas", "quokka-atlas", "~remote"]);
  expect(projects).not.toContain(own);
  expect(await call(false, "routing_stats", {}, "phone")).not.toContain(root);
});

test("what this PC learned reaches a remote client, and the other way round", async () => {
  use("harvest-marmalade", 12, A, TASK, Date.now() - HOUR);
  expect(await call(false, "route_task", { task: TASK, limit: 2 }, "phone")).toContain("read_skill path: harvest-marmalade");
  forget();
  for (let i = 0; i < 24; i++) {
    const at = Date.now() - (i + 1) * HOUR;
    remoteRoute(TASK, {}, "phone", at);
    remoteRead("harvest-marmalade", "phone", at + 1000);
  }
  expect(rows("kind = 'read'").length).toBe(24);
  expect(picks(A, TASK, Date.now())).toContain("harvest-marmalade");
});

test("a local read without a project never takes a remote client's words", () => {
  remoteRoute(TASK, {}, "phone", T0);
  recordRead("zorb-widget", undefined, [], T0 + 1000);
  expect(rows("kind = 'read'").map((e) => [e.project, e.words])).toEqual([["", ""]]);
});

test("ASTRAL_REMOTE_LEARNING=off leaves remote clients out, and only them", async () => {
  use("harvest-marmalade", 12, A, TASK, Date.now() - HOUR);
  const n = rows().length;
  process.env.ASTRAL_REMOTE_LEARNING = "off";
  try {
    expect(await call(false, "route_task", { task: TASK, limit: 2 }, "phone")).toBe(routeText(TASK, { limit: 2 }));
    await call(false, "read_skill", { path: "zorb-widget" }, "phone");
    expect(rows().length).toBe(n);
    expect(await call(false, "routing_stats", {}, "phone")).toContain("off for remote clients");
    localRoute(TASK, { limit: 2 });
    noteRead("zorb-widget");
    expect(rows().length).toBe(n + 2);
  } finally {
    delete process.env.ASTRAL_REMOTE_LEARNING;
  }
});

test("ASTRAL_LEARNING=off records and applies nothing", async () => {
  use("harvest-marmalade", 6);
  const n = rows().length;
  process.env.ASTRAL_LEARNING = "off";
  try {
    expect(learnedRoute(TASK, { limit: 2 }, A, "tool", (o) => routeText(TASK, o), T0)).toBe(routeText(TASK, { limit: 2 }));
    noteRead("zorb-widget");
    expect(localRoute(TASK, { limit: 2 })).toBe(routeText(TASK, { limit: 2 }));
    await call(false, "route_task", { task: TASK }, "phone");
    await call(false, "read_skill", { path: "zorb-widget" }, "phone");
    expect(rows().length).toBe(n);
    expect(statsText()).toContain("Learning is off");
  } finally {
    delete process.env.ASTRAL_LEARNING;
  }
});

const cli = join(import.meta.dir, "cli.ts");
const spawn = (args: string[], stdin = "") =>
  Bun.spawn([process.execPath, ...args], { stdin: new Blob([stdin]), stdout: "pipe", stderr: "pipe", env: { ...process.env } });
async function finish(child: ReturnType<typeof spawn>) {
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { out, err, code };
}

test("no prompt text reaches the database, from the hook or the server", async () => {
  const app = join(root, "private");
  mkdirSync(join(app, ".git"), { recursive: true });
  mkdirSync(data, { recursive: true });
  // Start the hook with the catalog cache it has in real use: scanning every pack anew takes seconds on a busy PC.
  const warm = join(import.meta.dir, "..", "data", "catalog-cache.json");
  if (existsSync(warm)) copyFileSync(warm, join(data, "catalog-cache.json"));
  const secret = ["sk", "-proj-", "Zq8xPlmN4vTr9wKd2bHs7yGaXc3"].join("");
  const prompt = `tell Zebediah Quillfeather that the zorbflux gaskets key is ${secret} before Thursday`;
  const hook = await finish(spawn([cli, "route"], JSON.stringify({ cwd: app, prompt })));
  expect(hook).toMatchObject({ code: 0, err: "" });
  expect(hook.out).toContain("skills that fit:");
  localRoute(prompt, { cwd: app });
  noteSearch(prompt);
  noteRead("plinth-gadget");
  remoteRoute(prompt, { project: prompt }, "phone");
  remoteSearch(prompt, "phone");
  remoteRead("plinth-gadget", "phone");
  rebuild();
  expect(rows().map((e) => e.kind)).toEqual(["route", "route", "read", "route", "read"]);
  expect(rows()[0]).toMatchObject({ project: "private" });
  expect(rows()[0].words.split(" ")).toContain("zorbflux");
  // open connections, so the write-ahead log is still there
  expect(existsSync(join(data, "memory.db-wal"))).toBe(true);
  for (const file of readdirSync(data)) {
    const bytes = readFileSync(join(data, file)).toString("latin1").toLowerCase();
    for (const word of ["zebediah", "quillfeather", "zq8xplmn", "thursday", "key is"]) expect(bytes, `${file}: ${word}`).not.toContain(word);
  }
});

test("a version-1 database is upgraded and keeps its memories", () => {
  mkdirSync(data, { recursive: true });
  const old = new Database(join(data, "memory.db"));
  old.run("PRAGMA journal_mode = WAL");
  old.run(MIGRATIONS[0]!);
  old.run("PRAGMA user_version = 1");
  old.run(`INSERT INTO memories (scope, kind, title, content, created_at, updated_at)
    VALUES ('global', 'gotcha', 'kept', 'still zebra here', 1, 1)`);
  old.close();
  use("zorb-widget", 2);
  expect((db().query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(MIGRATIONS.length);
  expect(search("zebra")[0]!.title).toBe("kept");
  expect(rows("kind = 'read'")).toHaveLength(2);
});

test("two processes record at once", async () => {
  const worker = (slug: string) => `
    const { learnedRoute, recordRead } = require(${JSON.stringify(join(import.meta.dir, "learn"))});
    const { route } = require(${JSON.stringify(join(import.meta.dir, "router"))});
    const project = { slug: "${slug}", stack: [] };
    for (let i = 0; i < 25; i++) {
      learnedRoute("${TASK}", { limit: 2 }, project, "hook", (o) => route("${TASK}", o), ${T0} + i * ${HOUR});
      try { recordRead("zorb-widget", project, [], ${T0} + i * ${HOUR} + 1000); } catch (e) { if (e.code !== "SQLITE_BUSY") throw e; }
    }`;
  const results = await Promise.all(["p", "q"].map((slug) => finish(spawn(["-e", worker(slug)]))));
  for (const r of results) expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
  // a write that had to wait too long is dropped, so this is not an exact count
  for (const slug of ["p", "q"]) {
    expect(rows(`project = '${slug}' AND kind = 'route'`).length).toBeGreaterThan(15);
    expect(rows(`project = '${slug}' AND kind = 'read'`).length).toBeGreaterThan(15);
  }
  expect(db().query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
}, 60_000);

test("a locked or broken database costs a route or a read nothing but what was learned", () => {
  use("zorb-widget", 1);
  const lock = new Database(join(data, "memory.db"));
  lock.run("BEGIN EXCLUSIVE");
  const plain = routeText(TASK, { limit: 2 });
  for (const [what, work] of [
    ["route", () => expect(learnedRoute(TASK, { limit: 2 }, A, "tool", (o) => routeText(TASK, o), T0)).toBe(plain)],
    ["read", () => noteRead("zorb-widget")],
  ] as const) {
    const started = performance.now();
    work();
    const ms = performance.now() - started;
    console.log(`locked database, ${what}: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(1000);
  }
  lock.run("ROLLBACK");
  lock.close();
  expect(rows()).toHaveLength(2);

  closeDb();
  for (const file of readdirSync(data)) rmSync(join(data, file));
  writeFileSync(join(data, "memory.db"), "this is not a database, not even close to one".repeat(20));
  expect(learnedRoute(TASK, { limit: 2 }, A, "tool", (o) => routeText(TASK, o))).toBe(plain);
  expect(() => noteRead("zorb-widget")).not.toThrow();
  expect(readSkill("zorb-widget")).toContain("steps");
});

test("only the newest events are kept", () => {
  db().run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_EVENTS})
    INSERT INTO events (kind, project, stack, words, skills, at) SELECT 'route', 'a', '', '', '', i FROM n`);
  recordRoute(["zorbflux"], A, [], "hook", T0);
  expect(db().query("SELECT count(*) AS n, min(id) AS oldest FROM events").get()).toEqual({ n: MAX_EVENTS, oldest: 2 });
});

test("index, gaps and forget-learning", () => {
  expect(rebuildIfDue(T0)).toBe(true);
  const index = () => JSON.parse(readFileSync(join(data, "learned.json"), "utf8"));
  const gaps = () => readFileSync(join(data, "gaps.md"), "utf8");
  use("zorb-widget", 3);
  expect(rebuildIfDue(T0 + HOUR)).toBe(false); // neither 10 new reads nor a day
  expect(rebuildIfDue(T0 + DAY)).toBe(true);
  expect(index().projects.a).toEqual([{ skill: "zorb-widget", uses: 3, lastUsed: "2026-01-01" }]);
  expect(index().topics.zorbflux).toEqual({ skill: "zorb-widget", uses: 3 });
  use("plinth-gadget", 10, B, TASK, T0 + DAY + 20 * HOUR);
  expect(rebuildIfDue(T0 + DAY + 21 * HOUR)).toBe(true); // 10 new reads
  expect(index().topics.zorbflux).toEqual({ skill: "plinth-gadget", uses: 10 });

  // a topic only the long tail knows: route_task has no direct curated match (falls back to general floor), then an aas skill is opened
  const covered = (w: string) => [...skills.values()].some((s) => s.words.has(w));
  const generalFloor = new Set(["contrarian", "grug-brain-skill", "verification-before-completion"]);
  const [id, word] = [...aas.keys()].flatMap((id) => id.split("-").map((w) => [id, w] as const))
    .find(([id, w]) => w.length > 6 && [...words(w)].every((x) => !covered(x)) && route(w).every((s) => generalFloor.has(s.slug)) && readable(id))!;
  const [stem] = [...words(word)];
  localRoute(word, {});
  expect(rows("kind = 'gap'").map((e) => e.words)).toEqual([stem!]);
  noteSearch(word);
  noteRead(`aas/${id}`);
  rebuild();
  expect(gaps()).toContain(`- ${stem} (2): aas/${id}`);
  expect(gaps()).toMatch(new RegExp(`- aas/${id} \\(1\\): bun run add skill "[^"]+"`));
  expect(statsText()).toContain(`${stem} (2) aas/${id}`);

  save({ scope: "global", kind: "gotcha", title: "kept", content: "zebra" });
  expect(run(["forget-learning"])).toContain("Forgot");
  expect(rows()).toEqual([]);
  expect(existsSync(join(data, "learned.json")) || existsSync(join(data, "gaps.md"))).toBe(false);
  expect(search("zebra")).toHaveLength(1);
  expect(forget()).toContain("Forgot");
});

function readable(id: string) {
  try {
    return !!readSkill(`aas/${id}`);
  } catch {
    return false;
  }
}

test("skills opened together in three sittings are offered together, and fade", () => {
  const sit = (day: number, ...slugs: string[]) => slugs.forEach((slug, i) => recordRead(slug, A, [], T0 + day * DAY + i * 60_000));
  sit(0, "zorb-widget", "harvest-marmalade");
  sit(1, "harvest-marmalade", "zorb-widget");
  expect(partners(T0 + 2 * DAY).size).toBe(0); // twice is chance
  sit(2, "zorb-widget", "harvest-marmalade");
  recordRead("plinth-gadget", A, [], T0 + 2 * DAY + HOUR); // another sitting
  recordRead("plinth-gadget", B, [], T0 + 2 * DAY + 90_000); // another project
  const now = T0 + 2 * DAY + 2 * HOUR;
  expect(partners(now).get("zorb-widget")).toEqual(["harvest-marmalade"]);
  expect(partners(now).get("harvest-marmalade")).toEqual(["zorb-widget"]);
  expect(partners(now).has("plinth-gadget")).toBe(false);
  expect(partners(now + 60 * DAY).size).toBe(0);

  // Offered beside the picks: never a pick itself, and the picks stay as they were.
  const without = route(TASK), tied = new Map([["zorb-widget", ["harvest-marmalade", "no-longer-installed"]]]);
  expect(route(TASK, { partners: tied }).map((s) => s.slug)).toEqual(without.map((s) => s.slug));
  expect(routeText("zorb-widget", { partners: tied })).toMatch(/Also available: harvest-marmalade/);
});

test("ties are worked out quickly from a full log", () => {
  const add = db().query("INSERT INTO events (kind, project, stack, words, skills, at) VALUES ('read', 'a', '', '', ?, ?)");
  db().transaction(() => { for (let i = 0; i < 5000; i++) add.run(`s${(i * 7) % 40}`, T0 + i * 5 * 60_000); })();
  const from = performance.now();
  partners(T0 + 5000 * 5 * 60_000);
  const took = performance.now() - from;
  console.log(`ties from 3,000 reads: ${took.toFixed(1)} ms`);
  expect(took).toBeLessThan(100);
});

test("words that go uncovered together are one gap, not several", () => {
  const ask = (words: string[], times: number) => { for (let i = 0; i < times; i++) recordRoute(words, A, [], "tool", T0 + i); };
  ask(["zorbflux", "vexillum", "marmalad"], 3);
  ask(["gasket"], 2);
  const text = statsText(undefined, T0 + HOUR, A);
  const line = text.split("\n").find((l) => l.includes("zorbflux"))!;
  expect(line).toContain("vexillum");
  expect(line).toContain("marmalad");
  expect(text.split("\n").filter((l) => /zorbflux|vexillum|marmalad/.test(l))).toHaveLength(1);
});
