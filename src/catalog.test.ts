// Writes only inside a fresh temporary folder: PACKS_ROOT may be a copy that is in use, so it is only read.
import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, unpinned } from "../scripts/add";
import { fsList, readSkill, skills } from "./catalog";
import { loadPacks, packs, PACKS_FILE, servers } from "./packs";
import { route, routeText, SUGGEST, taskWords } from "./router";
import { HELD, score, TUNE } from "../scripts/routing-cases";

const tmp = mkdtempSync(join(tmpdir(), "astral-"));
const __prevCortex = { home: process.env.ASTRAL_CORTEX_HOME, skip: process.env.ASTRAL_CORTEX_SKIP_INGEST };
process.env.ASTRAL_CORTEX_HOME = join(tmp, "cortex-home");
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
afterAll(() => {
  if (__prevCortex.home === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = __prevCortex.home;
  if (__prevCortex.skip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = __prevCortex.skip;
  rmSync(tmp, { recursive: true, force: true });
});
// Routing is checked among the stock packs, so that adding a skill or a pack cannot fail an update.
const STOCK = ["gstack", "mstack", "pstack", "superpowers", "ecc", "addyosmani", "anthropics", "ui-ux-pro-max", "taste-skill", "ponytail", "caveman"];
const first = (task: string) => route(task, { limit: 10 }).filter((s) => STOCK.includes(s.source)).slice(0, 2).map((s) => s.slug);

test("every skill of every pack is loaded: preferred bare, the rest <pack>/<name>", () => {
  expect(skills.size).toBeGreaterThan(500);
  for (const slug of ["systematic-debugging", "retro", "gstack-ship", "gstack/retro", "addyosmani/test-driven-development", "anthropics/xlsx"]) {
    expect(skills.has(slug)).toBe(true);
  }
  expect(skills.has("gstack/ship")).toBe(false); // already loaded as gstack-ship
  for (const slug of ["gstack/gstack-upgrade", "ecc/configure-ecc", "anthropics/template"]) expect(skills.has(slug)).toBe(false);
  expect([...skills.values()].some((s) => s.source === "composio")).toBe(true);
  for (const s of Object.values(servers)) if (s.command === "npx") expect(s.args[1]).toMatch(/.@\d+\.\d+\.\d+$/); // pinned, never @latest
});

test("namespaced slugs read, list and stay confined", () => {
  const s = skills.get("gstack/retro")!;
  const disk = readFileSync(join(s.root, "SKILL.md"), "utf8");
  for (const path of ["gstack/retro", "skill://gstack/retro/SKILL.md"]) expect(readSkill(path)).toEndWith(disk);
  expect(fsList("gstack/retro")).toContain("gstack/retro/SKILL.md");
  expect(fsList("gstack")).toContain("gstack/retro\n");
  expect(fsList()).toMatch(/\(\+\d+ more: fs_list ecc\)/);
  expect(fsList()).not.toContain("gstack/retro");
  for (const path of ["gstack/retro/../../.env", "gstack/retro/.env", "gstack/..", "ecc/../.env"]) {
    expect(() => readSkill(path)).toThrow();
    expect(() => fsList(path)).toThrow();
  }
});

test.each([
  ["debug flaky worker", "systematic-debugging"],
  ["audit code bloat", "ponytail-audit"],
  ["create a docx report", "docx"],
  ["write kubernetes deployment manifests", "ecc/kubernetes-patterns"],
  ["harden a django app against security holes", "ecc/django-security"],
  ["speed up a slow postgres query", "ecc/postgres-patterns"],
  ["plan a database migration", "ecc/database-migrations"],
  ["fill in a PDF form", "pdf"],
  ["make an excel spreadsheet with formulas", "anthropics/xlsx"],
  ["write rust unit tests", "ecc/rust-testing"],
  ["containerize the service with docker", "ecc/docker-patterns"],
  ["write end to end tests with playwright", "ecc/e2e-testing"],
  ["write a retro for this week", "retro"],
  ["create an animated gif for slack", "anthropics/slack-gif-creator"],
  ["build a react native screen", "ecc/react-native-patterns"],
  ["build an mcp server", "mcp-builder"],
])("routes %p to %p", (task, slug) => {
  expect(first(task)[0]).toBe(slug);
});

test("non-competing multi-skill picks, bridge routing, alternatives, stack and boost", () => {
  expect(route("create a docx report").length).toBe(1);
  // Competing design skills (taste-skill vs ui-ux-pro-max vs hallmark vs impeccable) must not both be loaded.
  const landing = route("design a landing page").map((s) => s.slug);
  const designEngines = landing.filter((s) => ["taste-skill", "ui-ux-pro-max", "hallmark", "impeccable", "ecc/frontend-design-direction"].includes(s));
  expect(designEngines.length).toBe(1);
  // Multi-part non-competing tasks can return >2 complementary skills without an artificial 2-skill cap.
  const multi = route("debug flaky worker, run security audit, and create a docx report").map((s) => s.slug);
  expect(multi.length).toBeGreaterThanOrEqual(3);
  // PC / REA tasks automatically include the astral-bridge routing directive.
  expect(routeText("inspect local repo on my pc and run rea binary analysis")).toContain("Bridge route (astral-bridge)");
  expect(routeText("debug flaky worker")).toMatch(/\nAlso available: [^\n]+, [^\n]+, [^\n]+$/);
  expect(first("add authentication to a fastapi endpoint")).toContain("ecc/fastapi-patterns");
  // "write unit tests" says nothing about a language: stack and boost break the tie.
  const place = (slug: string, options: object) => {
    const at = route("write unit tests", { limit: 10, ...options }).findIndex((s) => s.slug === slug);
    return at < 0 ? Infinity : at;
  };
  expect(place("ecc/csharp-testing", { stack: ["csharp"] })).toBeLessThan(place("ecc/csharp-testing", {}));
  expect(place("ecc/csharp-testing", { boost: ["ecc"] })).toBeLessThanOrEqual(place("ecc/csharp-testing", {}));
});

test("a skill dropped into a custom folder appears without a restart, and leaves again", () => {
  const before = process.env.CUSTOM_SKILLS_ROOT;
  process.env.CUSTOM_SKILLS_ROOT = join(tmp, "hot");
  try {
    expect(skills.has("zz-catalog-test")).toBe(false);
    const dir = join(tmp, "hot", "zz-catalog-test");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: zz-catalog-test\ndescription: Calibrate a quokka flux capacitor.\n---\nbody\n");
    const found = () => route("calibrate the quokka flux capacitor").map((s) => s.slug);
    expect(found()[0]).toBe("zz-catalog-test");
    expect(readSkill("zz-catalog-test")).toContain("body");
    renameSync(join(dir, "SKILL.md"), join(dir, "SKILL.off"));
    expect(found()).not.toContain("zz-catalog-test");
    expect(skills.has("zz-catalog-test")).toBe(false);
  } finally {
    if (before === undefined) delete process.env.CUSTOM_SKILLS_ROOT;
    else process.env.CUSTOM_SKILLS_ROOT = before;
  }
});

test("a bad packs.json entry is skipped, the rest load", () => {
  const file = join(tmp, "bad.json");
  writeFileSync(file, JSON.stringify({
    packs: [{ name: "ok", folder: "x", roots: ["."] }, { name: "climb", folder: "..", roots: ["."] }, { name: "out", folder: "x", roots: ["../.."] },
      { name: "alias", folder: "x", roots: ["."], alias: { a: "../../secret" } }, { name: "pref", folder: "x", roots: ["."], preferred: ["../x"] }],
    servers: { good: { command: "node", cwd: "." }, broken: { args: [] } },
  }));
  const loaded = loadPacks(file);
  expect(loaded.packs.map((p) => p.name)).toEqual(["ok"]);
  expect(Object.keys(loaded.servers)).toEqual(["good"]);
  expect(loaded.errors.length).toBe(5);
  writeFileSync(file, "not json");
  expect(loadPacks(file).errors.length).toBe(1);
  expect(packs.length).toBeGreaterThanOrEqual(STOCK.length); // the loaded packs are untouched
});

test("add: skills, packs and servers, never overwriting", () => {
  const file = join(tmp, "packs.json");
  cpSync(PACKS_FILE, file);
  const at = { file, root: tmp };

  expect(run(["skill", "--new", "zz-new-skill"], at)).toContain("Created");
  expect(Bun.YAML.parse(readFileSync(join(tmp, "custom/zz-new-skill/SKILL.md"), "utf8").split("---")[1]!)).toMatchObject({ name: "zz-new-skill" });
  expect(() => run(["skill", "--new", "zz-new-skill"], at)).toThrow("already exists");
  expect(() => run(["skill", "--new", "systematic-debugging"], at)).toThrow("taken");
  expect(() => run(["skill", "--new", "../x"], at)).toThrow("Bad skill name");

  const from = join(tmp, "elsewhere", "zz-copied");
  mkdirSync(from, { recursive: true });
  expect(() => run(["skill", from], at)).toThrow("No SKILL.md");
  writeFileSync(join(from, "SKILL.md"), "---\nname: zz-copied\ndescription: d\n---\n");
  writeFileSync(join(from, ".env"), "PLACEHOLDER=1");
  run(["skill", from], at);
  expect(existsSync(join(tmp, "custom/zz-copied/SKILL.md"))).toBe(true);
  expect(existsSync(join(tmp, "custom/zz-copied/.env"))).toBe(false);
  expect(() => run(["skill", from], at)).toThrow("already exists");

  mkdirSync(join(tmp, "acme-tools-v1.2.0/skills/hello"), { recursive: true });
  writeFileSync(join(tmp, "acme-tools-v1.2.0/skills/hello/SKILL.md"), "hi");
  writeFileSync(join(tmp, "acme-tools-v1.2.0/README.md"), "acme"); // a lone folder would be unwrapped as an archive
  expect(run(["pack", "acme-tools-v1.2.0"], at)).toContain('Added pack "acme-tools"');
  expect(loadPacks(file).packs.at(-1)).toMatchObject({ name: "acme-tools", folder: "acme-tools", roots: ["skills"] });
  expect(() => run(["pack", "acme-tools-v1.2.0"], at)).toThrow("already has");
  expect(() => run(["pack", "nothing-here"], at)).toThrow("not a folder");
  expect(() => run(["pack", ".."], at)).toThrow("not a folder");

  run(["server", "fine", "npx", "-y", "@scope/thing@1.2.3", "--flag"], at);
  expect(loadPacks(file).servers.fine).toMatchObject({ command: "npx", args: ["-y", "@scope/thing@1.2.3", "--flag"] });
  expect(() => run(["server", "fine", "node", "x.js"], at)).toThrow("already has");
  for (const bad of [["npx", "-y", "thing"], ["npx", "thing@latest"], ["npx", "thing@^1.0.0"], ["bunx", "thing@1"], ["node", "x@latest"]]) {
    expect(() => run(["server", "other", ...bad], at)).toThrow();
  }
  expect(unpinned("npx.cmd", ["--package=a@1.0.0", "a"])).toBe("");
  expect(unpinned("pnpm", ["dlx", "a"])).not.toBe("");

  expect(run(["list"], at)).toContain("server fine: npx -y @scope/thing@1.2.3 --flag");
  expect(() => run(["check"], at)).toThrow("no folder"); // the copied packs.json names stacks tmp does not hold
  expect(run(["check"])).toContain(`OK: ${packs.length} packs`);
  expect(() => run(["nonsense"], at)).toThrow("usage");
});

const suggested = (task: string) => route(task, SUGGEST).map((s) => s.slug);

test("everyday requests get a skill that fits, and small talk hits the Zero-Empty-Route general floor", () => {
  // Well below what the scoring reaches (bun run audit-routing), so that adding a skill cannot fail an update.
  for (const [cases, floor] of [[TUNE, 0.85], [HELD, 0.7]] as const) {
    const result = score(cases);
    expect(result.suggested / result.total).toBeGreaterThanOrEqual(floor);
    expect(result.generalFloored).toBe(result.smallTalk);
  }
});

test("words of any conversation never pollute taskWords, while Zero-Empty-Route returns general floor unless a skill is named", () => {
  for (const task of ["no wait, not that one", "thanks, that looks much better now", "do the last one first and then the other"]) {
    expect(suggested(task)).toEqual(["contrarian", "grug-brain-skill", "verification-before-completion"]);
    expect(taskWords(task)).toEqual([]);
  }
  expect(suggested("use wait-what on this message")).toContain("wait-what");
});

test("a skill for one language or product needs that to be in the task or the project", () => {
  expect(suggested("clean up the debug code we left in the app").filter((s) => /ios|android/.test(s))).toEqual([]);
  expect(suggested("clean up the debug code we left in the ios app").some((s) => /ios/.test(s))).toBe(true);
  const place = (stack: string[]) => route("write the tests for this module", { limit: 10, stack }).findIndex((s) => s.slug === "ecc/rust-testing");
  expect(place([])).toBe(-1);
  expect(place(["rust"])).toBeGreaterThanOrEqual(0);
});
