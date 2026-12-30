// Tests for Fixed 5-Tier Hierarchy, Zero-Empty-Route Law, Deterministic Duplicate Differentiation,
// Fast Catalog Disk Cache, Latency SLAs, and Safe Marker-Delimited setup.mjs Rule Sync.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonicalAliases, readSkill, skills } from "./catalog";
import { differentiateCandidates, precomputeOverlapClusters } from "./differentiation";
import { TIER1_MANDATORY_CODING, TIER2_CATEGORY_FLOOR, verifyHierarchyIntegrity } from "./hierarchy";
import { detectCategories, route, routeText, SUGGEST } from "./router";
import { categoryStarBoost, STAR_REGISTRY } from "./star-registry";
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
  const prompts = [
    "hi",
    "hello",
    "thanks",
    "ok",
    "what is 2+2",
    "yes",
    "no",
    "explain mutexes",
    "quick sanity check",
    "kamusta ka?",
    "salamat po",
    "ano ang idempotency?",
    "paano gumagana ang b-tree index?",
    "zzzz qqqq",
    "42",
    "sure, go ahead",
  ];

  for (const p of prompts) {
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
    expect(out, `routeText(${JSON.stringify(p)}) must auto-load primary skill`).toContain("auto_loaded:");
    expect(out).toContain("## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW):");
  }

  // Explanatory prompts include teach alongside general floor
  expect(route("explain mutexes").map((s) => s.slug)).toContain("teach");
  expect(route("ano ang idempotency?").map((s) => s.slug)).toContain("teach");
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
    const baseEnv = { ...process.env, ASTRAL_DATA: dir, ASTRAL_CORTEX_HOME: dir };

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

    // 6. Cached cli.ts route hook returns mandatory skills even on short prompts ("hi", "explain mutexes")
    const cli = resolve(import.meta.dir, "cli.ts");
    const shortRes = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({ cwd: resolve(import.meta.dir, ".."), prompt: "hi" }),
      encoding: "utf8",
      env: baseEnv,
    });
    expect(shortRes.status).toBe(0);
    expect(shortRes.stdout).toContain("MANDATORY skills that fit:");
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
      env: { ...process.env, ASTRAL_PACKS: empty, ASTRAL_DATA: join(empty, "data"), AAS_ROOT: empty },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("No skill packs are installed");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});
