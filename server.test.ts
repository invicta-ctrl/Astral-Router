import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const __cortexDir = mkdtempSync(join(tmpdir(), "router-server-test-cortex-"));
const __prevCortex = { home: process.env.ASTRAL_CORTEX_HOME, skip: process.env.ASTRAL_CORTEX_SKIP_INGEST, data: process.env.ASTRAL_DATA };
process.env.ASTRAL_CORTEX_HOME = __cortexDir;
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
afterAll(() => {
  if (__prevCortex.home === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = __prevCortex.home;
  if (__prevCortex.skip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = __prevCortex.skip;
  if (__prevCortex.data === undefined) delete process.env.ASTRAL_DATA; else process.env.ASTRAL_DATA = __prevCortex.data;
  rmSync(__cortexDir, { recursive: true, force: true });
});

import { aas, createServer, fsList, lookupRef, readSkill, refs, route, searchLongtail, skills } from "./server";

const body = (result: string) => result.slice(result.indexOf("\n") + 1);
const slugs = (task: string) => route(task, { limit: 10 }).map((s) => s.slug);

test("catalog: unique slugs, roots exist, only the two known gaps", async () => {
  const { missing } = await import("./server");
  expect(new Set(skills.keys()).size).toBe(skills.size);
  for (const s of skills.values()) expect(existsSync(s.root)).toBe(true);
  expect(missing).toEqual(["gstack/qa", "gstack/design-review"]);
  expect(refs.size).toBe(6);
});

test("routing", () => {
  expect(slugs("debug flaky worker")[0]).toBe("systematic-debugging");
  expect(slugs("audit code bloat")[0]).toBe("ponytail-audit");
  expect(slugs("create a docx report")[0]).toBe("docx");
  expect(["taste-skill", "ui-ux-pro-max"]).toContain(slugs("design a landing page")[0]!);
  expect(slugs("review this diff")).not.toContain("caveman-review");
  expect(slugs("caveman mode please")).toContain("caveman");
  expect(route("zzzz qqqq").map((s) => s.slug)).toEqual(["contrarian", "grug-brain-skill", "verification-before-completion"]);
  for (const s of route("free programming books and cheatsheets", { limit: 10 })) expect(s.slug in Object.fromEntries(refs)).toBe(false);
});

test("traversal and .env are rejected", () => {
  for (const path of [
    "../.env", "systematic-debugging/../../../.env", "C:/Windows/win.ini", "systematic-debugging/SKILL.md:x",
    "systematic-debugging\\..\\..\\.env", "/etc/passwd", "systematic-debugging/.env", "systematic-debugging/.ENV.",
    "cavecrew-builder/agents.json", "skill://../.env",
  ]) {
    expect(() => readSkill(path)).toThrow();
    expect(() => fsList(path)).toThrow();
  }
});

test("read_skill is verbatim, including line ranges and single-file skills", () => {
  for (const slug of ["systematic-debugging", "cavecrew-builder", [...skills.keys()].find((k) => k.startsWith("principles/"))!]) {
    const s = skills.get(slug)!;
    const disk = readFileSync(join(s.root, s.main), "utf8");
    expect(body(readSkill(slug))).toBe(disk);
    expect(body(readSkill(`skill://${slug}/SKILL.md`))).toBe(disk);
    expect(body(readSkill(slug, 2, 3))).toBe(disk.split(/(?<=\n)/).slice(1, 3).join(""));
  }
});

test("listing and reference lookup", () => {
  expect(fsList()).toContain("principles/");
  expect(fsList("ponytail")).toContain("ponytail/SKILL.md");
  expect(lookupRef("python", 2).split("\n").length).toBe(3);
});

test("AAS long tail: searchable and readable, never routed or listed", async () => {
  const lines = searchLongtail("blender").split("\n");
  expect(lines.length).toBe(5);
  for (const line of lines) expect(line).toMatch(/^aas\/\S+ — \S/);
  for (const path of [lines[0]!.split(" ")[0]!, "aas/2d-games", "skill://aas/2d-games/SKILL.md"]) {
    const result = readSkill(path);
    const root = /SKILL_ROOT: (.*) \| SOURCE: aas -->/.exec(result)![1]!;
    expect(body(result)).toBe(readFileSync(join(root, "SKILL.md"), "utf8"));
  }
  expect(fsList("aas/2d-games")).toContain("aas/2d-games/SKILL.md");
  expect(fsList("aas").split("\n").length).toBe(1);
  for (const path of ["aas/no-such-id-zz", "aas/2d-games/../../../../.env", "aas/2d-games/.env"]) {
    expect(() => readSkill(path)).toThrow();
  }
  // a path field that climbs out of <AAS_ROOT>/skills must be refused
  aas.set("evil", { id: "evil", path: "skills/../..", name: "", description: "", category: "" });
  expect(() => readSkill("aas/evil")).toThrow("Refused");
  aas.delete("evil");
  for (const task of ["blender animation", "debug flaky worker", "2d games"]) {
    for (const s of route(task, { limit: 10 })) expect(s.source).not.toBe("aas");
  }
  const listed = await (createServer({ local: false }) as any)._registeredResourceTemplates.skill.resourceTemplate.listCallback();
  expect(listed.resources.length).toBe(skills.size);
  expect(listed.resources.some((r: { uri: string }) => r.uri.startsWith("skill://aas/"))).toBe(false);
});

test("people and clients see Astral Router", () => {
  expect((createServer({ local: false }).server as any)._serverInfo).toMatchObject({ name: "astral-router", title: "Astral Router" });
});
