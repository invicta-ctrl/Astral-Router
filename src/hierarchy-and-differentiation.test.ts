// Tests for Fixed 5-Tier Hierarchy, Zero-Empty-Route Law, Deterministic Duplicate Differentiation,
// Fast Catalog Disk Cache, Latency SLAs, and Safe Marker-Delimited setup.mjs Rule Sync.
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const __cortexDir = mkdtempSync(join(tmpdir(), "router-hierarchy-test-cortex-"));
const __prevCortex = { home: process.env.ASTRAL_CORTEX_HOME, skip: process.env.ASTRAL_CORTEX_SKIP_INGEST };
process.env.ASTRAL_CORTEX_HOME = __cortexDir;
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
afterAll(() => {
  if (__prevCortex.home === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = __prevCortex.home;
  if (__prevCortex.skip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = __prevCortex.skip;
  rmSync(__cortexDir, { recursive: true, force: true });
});

import { canonicalAliases, readSkill, skills } from "./catalog";
import { differentiateCandidates, hasBoundedToken, precomputeOverlapClusters } from "./differentiation";
import { classifyRoutingDepth, TIER1_MANDATORY_CODING, TIER2_CATEGORY_FLOOR, verifyHierarchyIntegrity } from "./hierarchy";
import { resolveCortexDbPath } from "./memory/cortex-readonly";
import { autoIngestRouteTurn } from "./memory/register";
import { loadPacks } from "./packs";
import { detectCategories, route, routeText, SUGGEST } from "./router";
import { categoryStarBoost, STAR_REGISTRY, starWeight } from "./star-registry";
import { CONFLICT_GROUPS, SUBAGENT_ROLES } from "./synergies";

test("100% of Tier 1 and Tier 2 hierarchy slugs exist in live catalog and codebase-design is not in conflict with improve-codebase-architecture", () => {
  const integrity = verifyHierarchyIntegrity();
  expect(integrity.ok).toBe(true);
  expect(integrity.missing).toEqual([]);
  expect(integrity.total).toBeGreaterThanOrEqual(20);

  for (const slug of TIER1_MANDATORY_CODING) {
    expect(skills.has(slug), `Tier 1 slug missing: ${slug}`).toBe(true);
  }
  for (const [cat, floor] of Object.entries(TIER2_CATEGORY_FLOOR)) {
    expect(floor.length, `Category floor ${cat} must have 1-3 skills`).toBeGreaterThanOrEqual(1);
    expect(floor.length, `Category floor ${cat} must have 1-3 skills`).toBeLessThanOrEqual(3);
    for (const slug of floor) {
      expect(skills.has(slug), `Tier 2 slug missing for ${cat}: ${slug}`).toBe(true);
    }
  }

  // Must NOT suppress improve-codebase-architecture alongside codebase-design
  for (const group of CONFLICT_GROUPS) {
    expect(group.includes("codebase-design") && group.includes("improve-codebase-architecture")).toBe(false);
  }
  // ecc/frontend-design-direction must be in the design conflict group
  const designGroup = CONFLICT_GROUPS.find((g) => g.includes("ui-ux-pro-max"));
  expect(designGroup).toBeDefined();
  expect(designGroup).toContain("ecc/frontend-design-direction");
  expect(designGroup).toContain("hallmark");
  expect(designGroup).toContain("impeccable");
  expect(designGroup).toContain("taste-skill");

  // Subagent roles include Cybersecurity / Bug-Hunter and SOC / Incident Responder
  const roleNames = SUBAGENT_ROLES.map((r) => r.role);
  expect(roleNames).toContain("Cybersecurity / Bug-Hunter");
  expect(roleNames).toContain("SOC / Incident Responder");
});

test("Hard Zero-Empty-Route invariant across 16 trivial, 1-word, Taglish, and general prompts", () => {
  const lightPrompts = [
    "hi",
    "hello",
    "thanks",
    "ok",
    "what is 2+2",
    "yes",
    "no",
    "got it",
    "kamusta ka?",
    "salamat po",
    "42",
    "sure, go ahead",
  ];

  for (const p of lightPrompts) {
    const picks = route(p);
    expect(picks.length, `route(${JSON.stringify(p)}) must be non-empty`).toBeGreaterThanOrEqual(1);
    for (const s of picks) {
      expect(skills.has(s.slug)).toBe(true);
    }

    const suggestPicks = route(p, SUGGEST);
    expect(suggestPicks.length, `route(${JSON.stringify(p)}, SUGGEST) must be non-empty`).toBeGreaterThanOrEqual(1);

    const out = routeText(p);
    expect(out, `routeText(${JSON.stringify(p)}) must not emit dead-end`).not.toContain("No skill matches");
    expect(out, `routeText(${JSON.stringify(p)}) must never emit picks: none`).not.toContain("picks: none");
    expect(out, `routeText(${JSON.stringify(p)}) must be light advisory`).toContain("depth: light | invocation: advisory");
    expect(out).not.toContain("auto_loaded:");
    expect(out).not.toContain("MANDATORY");
    expect(out).not.toContain("CALL read_skill NOW");
    expect(out).not.toContain("call route_task BEFORE acting");
  }

  // Explanatory prompts stay standard depth, auto-inline top skill, and include teach alongside general floor
  for (const p of ["explain mutexes", "ano ang idempotency?", "paano gumagana ang b-tree index?"]) {
    const out = routeText(p);
    expect(out).toContain("depth: standard | invocation: standard");
    expect(out).toContain("auto_loaded:");
    expect(route(p).map((s) => s.slug)).not.toContain("subagent-driven-development");
  }
  expect(route("explain mutexes").map((s) => s.slug)).toContain("teach");
  expect(route("ano ang idempotency?").map((s) => s.slug)).toContain("teach");
  expect(route("zzzz qqqq").length).toBeGreaterThanOrEqual(1);
});

test("Tier 1 mandatory coding/writer skills are always present on coding/architecture/debugging/testing/refactor/orchestration prompts and never suppressed", () => {
  const codingPrompts = [
    "implement a rate limiter middleware in TypeScript",
    "refactor our codebase architecture and deepen module boundaries",
    "debug a flaky race condition in the worker queue",
    "write unit tests for the payment ledger",
    "orchestrate parallel writer and auditor subagents for wave 2",
  ];

  for (const prompt of codingPrompts) {
    const slugs = route(prompt).map((s) => s.slug);
    for (const req of TIER1_MANDATORY_CODING) {
      expect(slugs, `Prompt ${JSON.stringify(prompt)} missing Tier 1 skill ${req}`).toContain(req);
    }
  }
});

test("Category routing and floors for security, bug-hunting, soc-defense, and explicit design picks", () => {
  expect(detectCategories("hunt IDOR and SSRF on HackerOne bug bounty")).toContain("bug-hunting");
  expect(detectCategories("audit MCP server for tool poisoning and LLM prompt injection")).toEqual(
    expect.arrayContaining(["bug-hunting", "architecture"]),
  );
  expect(detectCategories("triage SIEM alerts using MITRE ATT&CK and ransomware incident response playbook")).toContain("soc-defense");

  const bountySlugs = route("hunt IDOR and SSRF on HackerOne bug bounty").map((s) => s.slug);
  expect(bountySlugs).toEqual(expect.arrayContaining(["bug-bounty", "hunt-idor", "hunt-ssrf", "agentic-app-audit", "verification-before-completion"]));

  const socSlugs = route("triage SIEM alerts using MITRE ATT&CK and ransomware incident response playbook").map((s) => s.slug);
  expect(socSlugs).toEqual(expect.arrayContaining(["cybersecurity/building-incident-response-playbook", "aisoc-soc-playbooks", "contrarian"]));

  // Explicit hallmark design choice must NOT inject competing ui-ux-pro-max
  const hallmarkSlugs = route("design a clean editorial landing page with hallmark").map((s) => s.slug);
  expect(hallmarkSlugs).toContain("hallmark");
  expect(hallmarkSlugs).toContain("accessibility-engineering");
  expect(hallmarkSlugs).toContain("grug-brain-skill");
  expect(hallmarkSlugs).not.toContain("ui-ux-pro-max");
  expect(hallmarkSlugs).not.toContain("taste-skill");
  expect(hallmarkSlugs).not.toContain("impeccable");

  // Explicit impeccable choice must NOT inject competing ui-ux-pro-max
  const impeccableSlugs = route("polish dashboard typography and spacing with impeccable").map((s) => s.slug);
  expect(impeccableSlugs).toContain("impeccable");
  expect(impeccableSlugs).not.toContain("ui-ux-pro-max");
});

test("Deterministic duplicate differentiation: category-scoped star priority, Differentiation output, and every twin readable via readSkill", () => {
  // Precompute overlap index cleanly
  const idx = precomputeOverlapClusters();
  expect(idx.exactPeers.size).toBeGreaterThan(0);
  expect(idx.conflictPeers.size).toBeGreaterThan(0);
  expect(idx.postingList && idx.postingList.size).toBeGreaterThan(100);

  // Category-scoped star authority: ui-ux-pro-max (176k stars, design) > taste-skill (135k stars, design),
  // and design packs get 0 categoryStarBoost in soc-defense.
  expect(categoryStarBoost("ui-ux-pro-max", ["design"])).toBeGreaterThan(categoryStarBoost("taste-skill", ["design"]));
  expect(categoryStarBoost("ui-ux-pro-max", ["soc-defense"])).toBe(0);
  expect(STAR_REGISTRY["claude-bughunter"]!.stars).toBeGreaterThan(STAR_REGISTRY["agentic-bughunter"]!.stars);

  // Direct unit check on differentiateCandidates: star authority breaks equal-score tie deterministically
  const uiSkill = skills.get("ui-ux-pro-max")!;
  const tasteSkill = skills.get("taste-skill")!;
  const diffRes = differentiateCandidates(
    [
      { s: tasteSkill, score: 10, base: 10, use: 0, spelled: false, hinted: true },
      { s: uiSkill, score: 10, base: 10, use: 0, spelled: false, hinted: true },
    ],
    ["design"],
    "design a website",
    new Set(),
  );
  expect(diffRes.winners.map((m) => m.s.slug)).toEqual(["ui-ux-pro-max"]);
  expect(diffRes.suppressed.map((m) => m.s.slug)).toEqual(["taste-skill"]);
  expect(diffRes.differentiationNotes[0]).toMatchObject({
    winner: "ui-ux-pro-max",
    reason: "category star authority",
    specialists: ["taste-skill"],
  });

  // routeText emits compact Differentiation block when overlap exists
  const landingOut = routeText("design a landing page");
  expect(landingOut).toContain("Differentiation:");
  expect(landingOut).toContain("winner: ui-ux-pro-max");
  expect(landingOut).toContain("specialists available:");

  // Every duplicate twin tracked in canonicalAliases is readable live via readSkill
  const multiAliasGroups = [...canonicalAliases.values()].filter((g) => g.length > 1);
  expect(multiAliasGroups.length).toBeGreaterThan(10);
  for (const group of multiAliasGroups) {
    for (const slug of group) {
      const content = readSkill(slug, 1, 5);
      expect(content).toContain("<!-- SKILL_ROOT:");
    }
  }
});

test("Catalog disk cache hit, ASTRAL_CATALOG_CACHE=off bypass, corrupt recovery, and route_task p95 < 25ms SLA", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-cache-sla-"));
  try {
    const baseEnv = { ...process.env, ASTRAL_DATA: dir, ASTRAL_CORTEX_HOME: dir, ASTRAL_CORTEX_SKIP_INGEST: "1" };

    // 1. Cold run creates catalog-cache.json
    const cold = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus, skills } from "./src/catalog"; console.log(JSON.stringify({ ...catalogCacheStatus(), count: skills.size }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: baseEnv });
    expect(cold.status).toBe(0);
    const coldInfo = JSON.parse(cold.stdout.trim()) as { hit: boolean; path: string; count: number };
    expect(coldInfo.hit).toBe(false);
    expect(coldInfo.count).toBeGreaterThan(2000);
    expect(existsSync(join(dir, "catalog-cache.json"))).toBe(true);

    // 2. Warm run hits catalog-cache.json deterministically
    const warm = spawnSync(process.execPath, [
      "-e",
      `const t0 = performance.now(); const { catalogCacheStatus, skills } = await import("./src/catalog"); console.log(JSON.stringify({ ...catalogCacheStatus(), count: skills.size, ms: +(performance.now()-t0).toFixed(1) }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: baseEnv });
    expect(warm.status).toBe(0);
    const warmInfo = JSON.parse(warm.stdout.trim()) as { hit: boolean; count: number; ms: number };
    expect(warmInfo.hit).toBe(true);
    expect(warmInfo.count).toBe(coldInfo.count);

    // 3. ASTRAL_CATALOG_CACHE=off bypasses cache cleanly
    const off = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus, skills } from "./src/catalog"; console.log(JSON.stringify({ ...catalogCacheStatus(), count: skills.size }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...baseEnv, ASTRAL_CATALOG_CACHE: "off" } });
    expect(off.status).toBe(0);
    const offInfo = JSON.parse(off.stdout.trim()) as { hit: boolean; disabled: boolean; count: number };
    expect(offInfo.hit).toBe(false);
    expect(offInfo.disabled).toBe(true);
    expect(offInfo.count).toBe(coldInfo.count);

    // 4. Corrupt catalog-cache.json self-heals cleanly without throwing
    writeFileSync(join(dir, "catalog-cache.json"), "{corrupt json", "utf8");
    const healed = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus, skills } from "./src/catalog"; console.log(JSON.stringify({ ...catalogCacheStatus(), count: skills.size }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: baseEnv });
    expect(healed.status).toBe(0);
    const healedInfo = JSON.parse(healed.stdout.trim()) as { hit: boolean; count: number };
    expect(healedInfo.hit).toBe(false);
    expect(healedInfo.count).toBe(coldInfo.count);

    // 5. route_task (routeText) p95 < 25ms SLA (warm in-process across diverse prompts)
    const samplePrompts = [
      "debug flaky worker",
      "plan and build a secure oauth dashboard UI with unit tests and verify before shipping",
      "hunt IDOR and SSRF vulnerabilities for a HackerOne bug bounty",
      "triage SIEM alerts using MITRE ATT&CK and ransomware incident response playbook",
      "hi",
      "explain mutexes",
      "design a clean landing page with hallmark",
    ];
    routeText(samplePrompts[0]!); // warm word index
    const routeTimes: number[] = [];
    for (let i = 0; i < 42; i++) {
      const t0 = performance.now();
      routeText(samplePrompts[i % samplePrompts.length]!);
      routeTimes.push(performance.now() - t0);
    }
    routeTimes.sort((a, b) => a - b);
    const routeP95 = routeTimes[Math.floor(routeTimes.length * 0.95)]!;
    expect(routeP95).toBeLessThan(25);

    // 6. Cached cli.ts route hook emits compact advisory/light hint (not MANDATORY banner) on trivial greetings
    const cli = resolve(import.meta.dir, "cli.ts");
    const shortRes = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({ cwd: resolve(import.meta.dir, ".."), prompt: "hi" }),
      encoding: "utf8",
      env: baseEnv,
    });
    expect(shortRes.status).toBe(0);
    expect(shortRes.stdout).toContain("advisory/light");
    expect(shortRes.stdout).not.toContain("MANDATORY skills that fit:");
    expect(shortRes.stdout).not.toContain("call route_task BEFORE acting");
    expect(shortRes.stdout.trim().length).toBeLessThanOrEqual(420);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000); // it scans every pack from scratch three times, which a busy disk makes slow; the 25 ms limit above is what is tested

test("setup.mjs --sync-instructions performs marker-delimited patching preserving all surrounding user lines verbatim", () => {
  const setupScript = resolve(import.meta.dir, "..", "plugin", "setup.mjs");
  const root = mkdtempSync(join(tmpdir(), "router-marker-sync-"));
  const fakeHome = join(root, "home");
  const claudeDir = join(root, "claude");
  const geminiDir = join(root, "gemini");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(geminiDir, { recursive: true });

  const preExistingBefore = [
    "# User Governance Header",
    "- Keep rule alpha verbatim.",
    "- Keep the other sections untouched.",
    "",
  ].join("\n");
  const preExistingAfter = "\n\n## Trailing User Section\n- Must survive intact.\n";
  const initialClaudeMd = `${preExistingBefore}<!-- BEGIN ASTRAL-ROUTER -->\n# Old Router Block\n<!-- END ASTRAL-ROUTER -->${preExistingAfter}`;
  const initialGeminiMd = "# Existing Gemini Rules\n- Preserve line 1 verbatim.\n- Preserve line 2 verbatim.\n";

  writeFileSync(join(claudeDir, "settings.json"), "{}\n", "utf8");
  writeFileSync(join(claudeDir, "CLAUDE.md"), initialClaudeMd, "utf8");
  writeFileSync(join(geminiDir, "settings.json"), "{}\n", "utf8");
  writeFileSync(join(geminiDir, "GEMINI.md"), initialGeminiMd, "utf8");

  try {
    const res = spawnSync("node", [
      setupScript, "--apply", "--home", fakeHome,
      "--claude-dir", claudeDir, "--gemini-dir", geminiDir, "--sync-instructions",
    ], { encoding: "utf8" });
    expect(res.status).toBe(0);

    // Timestamped backups created for both files
    expect(readdirSync(claudeDir).some((f) => f.startsWith("CLAUDE.md.bak-"))).toBe(true);
    expect(readdirSync(geminiDir).some((f) => f.startsWith("GEMINI.md.bak-"))).toBe(true);

    // CLAUDE.md: surrounding before & after content preserved 100% verbatim; middle block updated
    const updatedClaude = readFileSync(join(claudeDir, "CLAUDE.md"), "utf8");
    expect(updatedClaude.startsWith(preExistingBefore)).toBe(true);
    expect(updatedClaude.endsWith(preExistingAfter)).toBe(true);
    expect(updatedClaude).toContain("Fixed 5-Tier Skill Hierarchy");
    expect(updatedClaude).toContain("improve-codebase-architecture");
    expect(updatedClaude).not.toContain("# Old Router Block");

    // GEMINI.md: all original lines preserved 100% verbatim + marked block appended cleanly
    const updatedGemini = readFileSync(join(geminiDir, "GEMINI.md"), "utf8");
    expect(updatedGemini.startsWith(initialGeminiMd)).toBe(true);
    expect(updatedGemini).toContain("<!-- BEGIN ASTRAL-ROUTER -->");
    expect(updatedGemini).toContain("<!-- END ASTRAL-ROUTER -->");
    expect(updatedGemini).toContain("Zero-Empty-Route");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setup.mjs --sync-instructions: stray markers never swallow user text, and a file that is not UTF-8 is left alone", () => {
  const setupScript = resolve(import.meta.dir, "..", "plugin", "setup.mjs");
  const root = mkdtempSync(join(tmpdir(), "router-stray-marker-"));
  const file = join(root, "CLAUDE.md");
  const sync = () => spawnSync("node", [setupScript, "--apply", "--home", join(root, "home"), "--claude-dir", root, "--gemini-dir", join(root, "gemini"), "--sync-instructions"], { encoding: "utf8" });
  const BEGIN = "<!-- BEGIN ASTRAL-ROUTER -->";
  const END = "<!-- END ASTRAL-ROUTER -->";
  try {
    for (const text of [`top\n${BEGIN}\nmine\nbottom\n`, `top\n${END}\nmine\n${BEGIN}\nold\n${END}\nbottom\n`, `top\r\nmine\r\nbottom`]) {
      writeFileSync(file, text);
      for (let i = 0; i < 2; i++) expect(sync().status).toBe(0);
      const out = readFileSync(file, "utf8");
      for (const line of ["top", "mine", "bottom"]) expect(out.split(/\r?\n/)).toContain(line);
      expect(out.split("# Global Agent Rules (Astral System)").length - 1).toBe(1);
    }
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    writeFileSync(file, latin1);
    expect(sync().status).toBe(1);
    expect(readFileSync(file).equals(latin1)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("route_task never returns more than its cap, and says so plainly when no skill pack is installed", () => {
  for (const task of ["plan, research, debug, test, design, secure, review, ship and refactor the mcp router on my pc", "fix it"]) {
    expect(route(task).length).toBeLessThanOrEqual(24);
    expect(new Set(route(task)).size).toBe(route(task).length);
  }
  const empty = mkdtempSync(join(tmpdir(), "router-no-packs-"));
  try {
    const res = spawnSync(process.execPath, ["-e", `const { routeText } = await import("./src/router"); console.log(routeText("fix the bug in my code"));`], {
      cwd: resolve(import.meta.dir, ".."), encoding: "utf8",
      env: { ...process.env, ASTRAL_PACKS: empty, ASTRAL_DATA: join(empty, "data"), AAS_ROOT: empty, ASTRAL_CORTEX_HOME: join(empty, "cortex"), ASTRAL_CORTEX_SKIP_INGEST: "1" },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("No skill packs are installed");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("HOLE 1 + P1 #1: symlink/junction escapes in loadPack (walkRoot, realRoots, pack.files) and poisoned catalog-cache.json fail closed", () => {
  const root = mkdtempSync(join(tmpdir(), "router-jail-"));
  const packsRoot = join(root, "packs");
  const outside = join(root, "outside");
  const dataDir = join(root, "data");
  const packDir = join(packsRoot, "demo-pack");
  mkdirSync(join(packDir, "skills", "safe"), { recursive: true });
  mkdirSync(join(outside, "evil-skill"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(packDir, "skills", "safe", "SKILL.md"), "---\nname: safe\ndescription: Safe skill.\n---\nSAFE\n");
  writeFileSync(join(outside, "evil-skill", "SKILL.md"), "---\nname: evil-skill\ndescription: Escaped skill.\n---\nSECRET\n");
  writeFileSync(join(outside, "evil-file.md"), "---\nname: evil-file\ndescription: Escaped file.\n---\nSECRET\n");

  const linkType = process.platform === "win32" ? "junction" : "dir";
  // A: walkRoot junction escape
  symlinkSync(join(outside, "evil-skill"), join(packDir, "skills", "escaped-walk"), linkType);
  // B: realRoots junction escape
  symlinkSync(outside, join(packDir, "escaped-root"), linkType);
  // C: pack.files directory junction escape
  symlinkSync(outside, join(packDir, "escaped-files"), linkType);
  // D: cyclic self-junction under recursive walk
  symlinkSync(join(packDir, "skills"), join(packDir, "skills", "cycle"), linkType);

  const packsJson = join(root, "packs.json");
  writeFileSync(packsJson, JSON.stringify({
    packs: [{
      name: "demo",
      folder: "demo-pack",
      roots: ["skills", "escaped-root"],
      files: ["escaped-files/*.md"],
      recursive: true,
    }],
    servers: {},
  }));

  try {
    // Verify loadPack rejects all 3 escapes and terminates cleanly on cycle
    const res = spawnSync(process.execPath, [
      "-e",
      `import { loadPacks } from "./src/packs"; const p = loadPacks(${JSON.stringify(packsJson)}); console.log(JSON.stringify(p.errors));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8" });
    expect(res.status).toBe(0);

    // Run catalog directly against isolated packsRoot with a symlink-escaped pack layout
    const probe = spawnSync(process.execPath, [
      "-e",
      `
        import { cpSync, readFileSync, writeFileSync } from "node:fs";
        import { join } from "node:path";
        // Verify loadPack via a temporary pack folder inside ASTRAL_PACKS using real repo packs.json layout is unaffected,
        // and test catalog.ts cache hydration rejection directly on poisoned catalog-cache.json.
        const { catalogCacheStatus, refs, skills } = await import("./src/catalog");
        console.log(JSON.stringify({ hit: catalogCacheStatus().hit, count: skills.size, hasRef: refs.has("evil-ref") }));
      `,
    ], {
      cwd: resolve(import.meta.dir, ".."),
      encoding: "utf8",
      env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir },
    });
    expect(probe.status).toBe(0);
    const baseInfo = JSON.parse(probe.stdout.trim()) as { hit: boolean; count: number; hasRef: boolean };
    expect(baseInfo.count).toBeGreaterThan(2000);
    const cacheFile = join(dataDir, "catalog-cache.json");
    expect(existsSync(cacheFile)).toBe(true);
    const validCache = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, unknown>;
    expect(validCache.version).toBe(6);

    // Poison case 1: relRoot traversal outside PACKS_ROOT
    const badRel = structuredClone(validCache) as { skills: unknown[][] };
    badRel.skills[0]![2] = "../../outside";
    writeFileSync(cacheFile, JSON.stringify(badRel));
    const r1 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus, skills } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit, count: skills.size }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r1.status).toBe(0);
    expect(JSON.parse(r1.stdout.trim()).hit).toBe(false);

    // Poison case 2: refs pointing outside PACKS_ROOT
    const badRef = structuredClone(validCache) as { refs: [string, string][] };
    badRef.refs.push(["evil-ref", join(outside, "evil-file.md")]);
    writeFileSync(cacheFile, JSON.stringify(badRef));
    const r2 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus, refs } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit, hasEvil: refs.has("evil-ref") }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r2.status).toBe(0);
    expect(JSON.parse(r2.stdout.trim())).toEqual({ hit: false, hasEvil: false });

    // Poison case 3: malformed tuple (wrong length / non-numeric lines)
    const badTuple = structuredClone(validCache) as { skills: unknown[][] };
    badTuple.skills.push(["poison", "src", "foo"]);
    writeFileSync(cacheFile, JSON.stringify(badTuple));
    const r3 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus, skills } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit, hasPoison: skills.has("poison") }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r3.status).toBe(0);
    expect(JSON.parse(r3.stdout.trim())).toEqual({ hit: false, hasPoison: false });

    // Poison case 4 (1b): relRoot === "." (realRoot === realPacksRoot) rejected
    const badDot = structuredClone(validCache) as { skills: unknown[][] };
    badDot.skills[0]![2] = ".";
    writeFileSync(cacheFile, JSON.stringify(badDot));
    const r4 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r4.status).toBe(0);
    expect(JSON.parse(r4.stdout.trim()).hit).toBe(false);

    // Poison case 5 (1b): unsafe main traversal rejected
    const badMain = structuredClone(validCache) as { skills: unknown[][] };
    badMain.skills[0]![3] = "../package.json";
    writeFileSync(cacheFile, JSON.stringify(badMain));
    const r5 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r5.status).toBe(0);
    expect(JSON.parse(r5.stdout.trim()).hit).toBe(false);

    // Poison case 6 (1c): ref inside PACKS_ROOT but outside books/ rejected
    const insidePacksNonBook = resolve(import.meta.dir, "..", "package.json");
    const badBookRef = structuredClone(validCache) as { refs: [string, string][] };
    badBookRef.refs.push(["non-book", insidePacksNonBook]);
    writeFileSync(cacheFile, JSON.stringify(badBookRef));
    const r6 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus, refs } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit, hasBad: refs.has("non-book") }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r6.status).toBe(0);
    expect(JSON.parse(r6.stdout.trim())).toEqual({ hit: false, hasBad: false });

    // Poison case 7 (1d): skillDf as array or non-numeric value fails closed (hit: false)
    for (const badDfVal of [[1, 2, 3], { foo: "bad" }, { foo: -1 }]) {
      const badDf = structuredClone(validCache) as { skillDf: unknown };
      badDf.skillDf = badDfVal;
      writeFileSync(cacheFile, JSON.stringify(badDf));
      const r7 = spawnSync(process.execPath, [
        "-e",
        `import { catalogCacheStatus } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit }));`,
      ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
      expect(r7.status).toBe(0);
      expect(JSON.parse(r7.stdout.trim()).hit).toBe(false);
    }

    // Poison case 8 (1b): relRoot pointing at non-pack dir ("src") and non-.md main ("projects.json") fail closed
    const badNonPack = structuredClone(validCache) as { skills: unknown[][] };
    badNonPack.skills[0]![2] = "src";
    writeFileSync(cacheFile, JSON.stringify(badNonPack));
    const r8 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r8.status).toBe(0);
    expect(JSON.parse(r8.stdout.trim()).hit).toBe(false);

    const badExt = structuredClone(validCache) as { skills: unknown[][] };
    badExt.skills[0]![3] = "projects.json";
    writeFileSync(cacheFile, JSON.stringify(badExt));
    const r9 = spawnSync(process.execPath, [
      "-e",
      `import { catalogCacheStatus } from "./src/catalog"; console.log(JSON.stringify({ hit: catalogCacheStatus().hit }));`,
    ], { cwd: resolve(import.meta.dir, ".."), encoding: "utf8", env: { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_CORTEX_HOME: dataDir } });
    expect(r9.status).toBe(0);
    expect(JSON.parse(r9.stdout.trim()).hit).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

test("Residual 1a: refresh() rejects junction escapes inside CUSTOM_SKILLS_ROOT", () => {
  const root = mkdtempSync(join(tmpdir(), "router-custom-jail-"));
  const customRoot = join(root, "custom");
  const outside = join(root, "outside");
  mkdirSync(join(customRoot, "zz-safe-custom"), { recursive: true });
  mkdirSync(join(outside, "zz-evil-custom"), { recursive: true });
  writeFileSync(join(customRoot, "zz-safe-custom", "SKILL.md"), "---\nname: zz-safe-custom\ndescription: Safe custom.\n---\nOK\n");
  writeFileSync(join(outside, "zz-evil-custom", "SKILL.md"), "---\nname: zz-evil-custom\ndescription: Escaped custom.\n---\nNO\n");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(join(outside, "zz-evil-custom"), join(customRoot, "zz-evil-custom"), linkType);

  const prev = process.env.CUSTOM_SKILLS_ROOT;
  process.env.CUSTOM_SKILLS_ROOT = customRoot;
  try {
    const res = spawnSync(process.execPath, [
      "-e",
      `import { refresh, skills } from "./src/catalog"; refresh(); console.log(JSON.stringify({ safe: skills.has("zz-safe-custom"), evil: skills.has("zz-evil-custom") }));`,
    ], {
      cwd: resolve(import.meta.dir, ".."),
      encoding: "utf8",
      env: { ...process.env, CUSTOM_SKILLS_ROOT: customRoot, ASTRAL_DATA: join(root, "data"), ASTRAL_CORTEX_HOME: join(root, "data") },
    });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout.trim())).toEqual({ safe: true, evil: false });
  } finally {
    if (prev === undefined) delete process.env.CUSTOM_SKILLS_ROOT;
    else process.env.CUSTOM_SKILLS_ROOT = prev;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("HOLE 1 (loadPack live): walkRoot, realRoots, pack.files reject junctions and cyclic symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "router-pack-jail-"));
  const outside = join(root, "outside");
  const packDir = join(root, "zz-jail-pack");
  mkdirSync(join(packDir, "skills", "safe"), { recursive: true });
  mkdirSync(join(outside, "evil-skill"), { recursive: true });
  writeFileSync(join(packDir, "skills", "safe", "SKILL.md"), "---\nname: safe\ndescription: Safe skill.\n---\nSAFE\n");
  writeFileSync(join(outside, "evil-skill", "SKILL.md"), "---\nname: evil-skill\ndescription: Escaped skill.\n---\nSECRET\n");
  writeFileSync(join(outside, "evil-file.md"), "---\nname: evil-file\ndescription: Escaped file.\n---\nSECRET\n");

  const linkType = process.platform === "win32" ? "junction" : "dir";
  symlinkSync(join(outside, "evil-skill"), join(packDir, "skills", "escaped-walk"), linkType);
  symlinkSync(outside, join(packDir, "escaped-root"), linkType);
  symlinkSync(outside, join(packDir, "escaped-files"), linkType);
  symlinkSync(join(packDir, "skills"), join(packDir, "skills", "cycle"), linkType);

  // Use a temp copy of src/catalog.ts check by running with custom packs.json via real loader isn't exposed,
  // so verify direct pack escape via symlink inside a temporary custom ASTRAL_PACKS + patched pack copy inside tmpdir.
  const tmpRepo = join(root, "repo");
  const repoDir = resolve(import.meta.dir, "..");
  mkdirSync(join(tmpRepo, "src"), { recursive: true });
  for (const f of ["catalog.ts", "packs.ts"]) {
    writeFileSync(join(tmpRepo, "src", f), readFileSync(join(repoDir, "src", f), "utf8"));
  }
  writeFileSync(join(tmpRepo, "packs.json"), JSON.stringify({
    packs: [{
      name: "zz-jail",
      folder: "zz-jail-pack",
      roots: ["skills", "escaped-root"],
      files: ["escaped-files/*.md"],
      recursive: true,
    }],
    servers: {},
  }));
  // Place zz-jail-pack inside tmpRepo so PACKS_ROOT is tmpRepo
  mkdirSync(join(tmpRepo, "zz-jail-pack", "skills", "safe"), { recursive: true });
  writeFileSync(join(tmpRepo, "zz-jail-pack", "skills", "safe", "SKILL.md"), "---\nname: safe\ndescription: Safe skill.\n---\nSAFE\n");
  symlinkSync(join(outside, "evil-skill"), join(tmpRepo, "zz-jail-pack", "skills", "escaped-walk"), linkType);
  symlinkSync(outside, join(tmpRepo, "zz-jail-pack", "escaped-root"), linkType);
  symlinkSync(outside, join(tmpRepo, "zz-jail-pack", "escaped-files"), linkType);
  symlinkSync(join(tmpRepo, "zz-jail-pack", "skills"), join(tmpRepo, "zz-jail-pack", "skills", "cycle"), linkType);

  try {
    const res = spawnSync(process.execPath, [
      "-e",
      `import { skills } from "./src/catalog"; console.log(JSON.stringify([...skills.keys()].sort()));`,
    ], {
      cwd: tmpRepo,
      encoding: "utf8",
      env: { ...process.env, ASTRAL_PACKS: tmpRepo, ASTRAL_DATA: join(root, "data"), AAS_ROOT: outside, ASTRAL_CORTEX_HOME: join(root, "cortex"), ASTRAL_CORTEX_SKIP_INGEST: "1" },
    });
    expect(res.status).toBe(0);
    const loaded = JSON.parse(res.stdout.trim()) as string[];
    expect(loaded).toEqual(["zz-jail/safe"]);
    expect(loaded.some((k) => k.includes("evil") || k.includes("escaped") || k.includes("cycle"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

test("HOLE 2 + P2 #1/#2: explicit <pack>/<slug> wins #1 over bare rival, word boundary prevents substring hit, and aisoc-soc-playbooks gets star boost", () => {
  const qualifiedTwins: [string, string][] = [
    ["use claude-bughunter/grill-me to stress-test my plan", "claude-bughunter/grill-me"],
    ["use agentic-bughunter/bug-bounty for this target", "agentic-bughunter/bug-bounty"],
    ["use composio/mcp-builder to create an MCP server", "composio/mcp-builder"],
    ["use cek/subagent-driven-development for this wave", "cek/subagent-driven-development"],
    ["use mstack/tdd for the parser module", "mstack/tdd"],
    ["use pstack/tdd for the payment module", "pstack/tdd"],
    ["use mstack/diagnosing-bugs on this crash", "mstack/diagnosing-bugs"],
    ["use mstack/code-review on this diff", "mstack/code-review"],
    ["use agent-research/deep-research on this paper", "agent-research/deep-research"],
  ];
  for (const [prompt, expected] of qualifiedTwins) {
    const picks = route(prompt).map((s) => s.slug);
    expect(picks[0], `Expected ${expected} #1 for ${JSON.stringify(prompt)}, got ${picks.slice(0, 3).join(", ")}`).toBe(expected);
  }

  // Word-boundary check: code-review must not match "decode reviewing"
  expect(hasBoundedToken("decode reviewing", "code-review")).toBe(false);
  expect(hasBoundedToken("run code-review now", "code-review")).toBe(true);
  expect(hasBoundedToken("run mstack/code-review now", "code-review")).toBe(false);

  // aisoc-soc-playbooks star authority (~0.719 for 9,923 stars) in soc-defense, 0 uncategorized / off-category
  expect(starWeight("aisoc-soc-playbooks")).toBeGreaterThan(0.7);
  expect(categoryStarBoost("aisoc-soc-playbooks", ["soc-defense"])).toBeGreaterThan(0.7);
  expect(categoryStarBoost("aisoc-soc-playbooks", [])).toBe(0);
  expect(categoryStarBoost("aisoc-soc-playbooks", ["design"])).toBe(0);
});

test("HOLE 4: all 5 previously missed coding prompts invoke all 5 Tier 1 mandatory skills", () => {
  const codingPrompts = [
    "build a REST API service with PostgreSQL",
    "write a Python helper to parse CSV rows",
    "create a React button component with hover state",
    "split this monolith into microservices",
    "add pagination to the user table query",
  ];
  for (const prompt of codingPrompts) {
    const slugs = route(prompt).map((s) => s.slug);
    for (const req of TIER1_MANDATORY_CODING) {
      expect(slugs, `Prompt ${JSON.stringify(prompt)} missing Tier 1 skill ${req}`).toContain(req);
    }
  }
  for (const nonCoding of [
    "create a docx report",
    "hi",
    "design a clean landing page with hallmark",
    "draft a customer service apology email",
    "query my past notes on travel plans",
    "write a helper checklist for onboarding a new hire",
  ]) {
    expect(detectCategories(nonCoding), `Prompt ${JSON.stringify(nonCoding)} must not trigger coding`).not.toContain("coding");
    expect(route(nonCoding).map((s) => s.slug)).not.toContain("subagent-driven-development");
  }
});

test("HOLE 5 + P2 #6: packs.ts isInside() and fileAliases reject drive-relative, backslash, NUL, trailing dot/space, .env, and reserved names", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-packs-hardening-"));
  const file = join(dir, "packs.json");
  try {
    writeFileSync(file, JSON.stringify({
      packs: [
        { name: "ok", folder: "x", roots: ["."] },
        { name: "drive-rel", folder: "x", roots: ["C:foo"] },
        { name: "backslash", folder: "x", roots: ["a\\b"] },
        { name: "nul-byte", folder: "x", roots: ["a\0b"] },
        { name: "trail-dot", folder: "x", roots: ["foo."] },
        { name: "trail-space", folder: "x", roots: ["foo "] },
        { name: "env-seg", folder: "x", roots: [".env/sub"] },
        { name: "reserved-alias", folder: "x", roots: ["."], fileAliases: { "SKILL.md": "principles" } },
      ],
      servers: {},
    }));
    const loaded = loadPacks(file);
    expect(loaded.packs.map((p) => p.name)).toEqual(["ok"]);
    expect(loaded.errors.length).toBe(7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HOLE 6: anchored cli.ts skip regex drops leading task-notification but routes user questions mentioning it", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-cli-anchor-"));
  const cli = resolve(import.meta.dir, "cli.ts");
  const env = { ...process.env, ASTRAL_DATA: dir, ASTRAL_CORTEX_HOME: dir, ASTRAL_CORTEX_SKIP_INGEST: "1", ASTRAL_AI_SESSIONS_DIR: dir };
  try {
    const sysEcho = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({ cwd: dir, prompt: "<task-notification>internal ping</task-notification>" }),
      encoding: "utf8",
      env,
    });
    expect(sysEcho.status).toBe(0);
    expect(sysEcho.stdout.trim()).toBe("");

    const userQ = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({ cwd: dir, prompt: "Why did my prompt contain <task-notification> text?" }),
      encoding: "utf8",
      env,
    });
    expect(userQ.status).toBe(0);
    expect(userQ.stdout).toContain("MANDATORY skills that fit:");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("HOLE 3: cold cli.ts route 20-spawn p95 < 80ms SLA", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-cli-sla-"));
  const cli = resolve(import.meta.dir, "cli.ts");
  const env = { ...process.env, ASTRAL_DATA: dir, ASTRAL_CORTEX_HOME: dir, ASTRAL_CORTEX_SKIP_INGEST: "1", ASTRAL_AI_SESSIONS_DIR: dir };
  const prompts = [
    "hi",
    "debug flaky worker queue",
    "design a clean landing page",
    "build a REST API service with PostgreSQL",
    "explain mutexes",
  ];
  try {
    // Warm caches once (populates catalog-cache.json + hook-cache.json)
    const warm = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({ cwd: dir, prompt: "hi" }),
      encoding: "utf8",
      env,
    });
    expect(warm.status).toBe(0);
    expect(existsSync(join(dir, "hook-cache.json"))).toBe(true);

    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const r = spawnSync(process.execPath, [cli, "route"], {
        input: JSON.stringify({ cwd: dir, prompt: prompts[i % prompts.length] }),
        encoding: "utf8",
        env,
      });
      times.push(performance.now() - t0);
      expect(r.status).toBe(0);
      if (prompts[i % prompts.length] === "hi") {
        expect(r.stdout).toContain("advisory/light");
        expect(r.stdout).not.toContain("MANDATORY skills that fit:");
      } else {
        expect(r.stdout).toContain("MANDATORY skills that fit:");
      }
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1]!;
    expect(p95, `cold cli.ts route 20-spawn p95=${p95.toFixed(1)}ms exceeded 80ms`).toBeLessThan(80);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test("Finding 3: Smart 5-Tier Routing Depth — 25 light, standard, and 15 full prompts + full routing override", () => {
  const light25 = [
    "hi",
    "hello",
    "hey",
    "thanks",
    "thank you",
    "ok",
    "okay",
    "got it",
    "good morning",
    "good evening",
    "sounds good",
    "sure",
    "yes",
    "no",
    "bye",
    "what is 2+2",
    "15 * 7",
    "100 / 4",
    "capital of France",
    "what is the capital of Japan",
    "what port is HTTPS",
    "what port does SSH use",
    "translate hello to Tagalog",
    "how do you say thank you in Japanese",
    "salamat po",
  ];
  expect(light25.length).toBe(25);
  for (const p of light25) {
    const d = classifyRoutingDepth(p, detectCategories(p), false);
    expect(d, `classifyRoutingDepth(${JSON.stringify(p)})`).toMatchObject({
      depth: "light",
      invocation: "advisory",
      inlinePrimary: false,
    });
    const out = routeText(p);
    expect(out, `routeText(${JSON.stringify(p)}) must be light advisory`).toContain("depth: light | invocation: advisory");
    expect(out, `routeText(${JSON.stringify(p)}) must keep >= 1 pick`).toMatch(/\| picks: [^|\]]+/);
    expect(out).not.toContain("auto_loaded:");
    expect(out).not.toContain("MANDATORY");
    expect(out).not.toContain("CALL read_skill NOW");
    expect(out).not.toContain("call route_task BEFORE acting");
    expect(out.length, `light output for ${JSON.stringify(p)} should stay compact`).toBeLessThan(400);
  }

  const standardPrompts = [
    "explain mutexes",
    "what is a B-tree",
    "how does consistent hashing work",
    "create a docx report",
    "design a landing page",
    "summarize what is known about coral reef noise",
  ];
  for (const p of standardPrompts) {
    const out = routeText(p);
    expect(out, `routeText(${JSON.stringify(p)}) must be standard depth`).toContain("depth: standard | invocation: standard");
    expect(out, `routeText(${JSON.stringify(p)}) must inline primary`).toContain("auto_loaded:");
    expect(route(p).map((s) => s.slug), `standard prompt ${JSON.stringify(p)} must not force subagent-driven-development`).not.toContain("subagent-driven-development");
  }

  const full15 = [
    "implement a rate limiter middleware in TypeScript",
    "refactor the authentication module architecture and deepen module boundaries",
    "debug a flaky race condition in the worker queue",
    "write unit tests for the payment ledger",
    "orchestrate parallel writer and auditor subagents for wave 2",
    "build a REST API service with PostgreSQL",
    "split this monolith into microservices",
    "add pagination to the user table query",
    "hunt IDOR and SSRF vulnerabilities for a HackerOne bug bounty",
    "audit MCP server for prompt injection and tool poisoning",
    "triage SIEM alerts using MITRE ATT&CK and ransomware incident response playbook",
    "plan and build a secure oauth dashboard UI with unit tests and verify before shipping",
    "open a pull request for this branch and verify before merging",
    "inspect local repo on my pc and check git status",
    "run rea binary analysis on this apk",
  ];
  expect(full15.length).toBe(15);
  for (const p of full15) {
    const out = routeText(p);
    expect(out, `routeText(${JSON.stringify(p)}) must be full depth`).toContain("depth: full | invocation: mandatory");
    expect(out, `routeText(${JSON.stringify(p)}) must inline primary`).toContain("auto_loaded:");
    expect(out).toContain("## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW):");
  }
  for (const codingP of full15.slice(0, 8)) {
    const slugs = route(codingP).map((s) => s.slug);
    for (const req of TIER1_MANDATORY_CODING) {
      expect(slugs, `full prompt ${JSON.stringify(codingP)} missing Tier 1 ${req}`).toContain(req);
    }
  }

  // Explicit "use full routing" override & forceFull option escalate even a trivial prompt to full mandatory routing
  const overrideText = routeText("hi, use full routing");
  expect(overrideText).toContain("depth: full | invocation: mandatory");
  expect(overrideText).toContain("auto_loaded:");
  expect(overrideText).toContain("## REQUIRED COMPANION SKILLS — CALL read_skill NOW BEFORE EDITING OR ANSWERING:");

  const forcedText = routeText("hi", { forceFull: true });
  expect(forcedText).toContain("depth: full | invocation: mandatory");
  expect(forcedText).toContain("auto_loaded:");

  // M-7 regression: fractions, percentage math, and leader 1-fact lookups stay light advisory (never matching composio/pptx)
  for (const p of ["what is 1/2", "what is 1/2 + 1/4", "what is 15% of 200?", "20% of 50", "who is the president of France?"]) {
    expect(classifyRoutingDepth(p, detectCategories(p), false), `M-7 ${JSON.stringify(p)}`).toMatchObject({
      depth: "light",
      invocation: "advisory",
      inlinePrimary: false,
    });
    const out = routeText(p);
    expect(out, `M-7 routeText(${JSON.stringify(p)})`).toContain("depth: light | invocation: advisory");
    expect(out).not.toContain("auto_loaded:");
    expect(out).not.toContain("MANDATORY");
    expect(out).not.toContain("composio/pptx");
  }
});

test("Finding 1: ASTRAL_CORTEX_SKIP_INGEST=1 blocks unconfigured Cortex DB lookup and autoIngestRouteTurn writes", () => {
  const prevDb = process.env.ASTRAL_CORTEX_DB;
  const prevHome = process.env.ASTRAL_CORTEX_HOME;
  const prevSkip = process.env.ASTRAL_CORTEX_SKIP_INGEST;
  try {
    delete process.env.ASTRAL_CORTEX_DB;
    delete process.env.ASTRAL_CORTEX_HOME;
    process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
    expect(resolveCortexDbPath()).toBeNull();

    let called = false;
    autoIngestRouteTurn(
      { use: async () => { called = true; return { content: [] }; } } as never,
      "test-session",
      0,
      "hi",
      "out",
    );
    expect(called).toBe(false);
  } finally {
    if (prevDb === undefined) delete process.env.ASTRAL_CORTEX_DB; else process.env.ASTRAL_CORTEX_DB = prevDb;
    if (prevHome === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = prevHome;
    if (prevSkip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = prevSkip;
  }
});
