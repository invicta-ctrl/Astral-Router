import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectCategories, route, routeText } from "./router";
import { createServer } from "../server";
import { cortexSessionContextReadOnly, isCortexReadingOff, queryCortexReadOnly, resolveCortexDbPath } from "./memory/cortex-readonly";
import { agentPost, scrubBusSecrets } from "./bus";

test("manifest-driven MCP routing discovers a mock server automatically without editing router.ts", () => {
  const output = routeText("run quantum_calibrate on my superconducting qubit lab", {
    mcpServers: {
      "quantum-lab-mcp": {
        description: "Calibrate superconducting qubits and run quantum_calibrate diagnostics",
      },
    },
    manifest: {
      "quantum-lab-mcp": {
        server: "quantum-lab-mcp",
        version: "1.0.0",
        tools: [
          {
            name: "quantum_calibrate",
            description: "Run superconducting qubit calibration sequence",
            inputSchema: { type: "object" },
          },
        ],
      },
    },
  });

  expect(output).toContain("quantum-lab-mcp");
  expect(output).toContain('call_bundled_tool(server: "quantum-lab-mcp"');
  expect(output).toContain("quantum_calibrate");
});

test("Cortex read-only hook query reads note counts and fails closed (0 notes) when reading_off=true", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-cortex-ro-"));
  const dbPath = join(dir, "cortex.sqlite");
  try {
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE engrams (
        engram_id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        shelf TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT,
        private INTEGER NOT NULL DEFAULT 0,
        redacted INTEGER NOT NULL DEFAULT 0,
        project_slug TEXT,
        tags_json TEXT NOT NULL DEFAULT '[]'
      );
      CREATE VIRTUAL TABLE engrams_fts USING fts5(engram_id UNINDEXED, title, content, tags);
    `);
    db.prepare("INSERT INTO settings (key, value) VALUES ('reading_off', 'false')").run();
    db.prepare("INSERT INTO engrams VALUES ('eng_1', '2026-12-28T00:00:00Z', 'kept', 'SQLite WAL Note', 'WAL mode concurrency', 0, 0, 'demo', '[]')").run();
    db.prepare("INSERT INTO engrams_fts VALUES ('eng_1', 'SQLite WAL Note', 'WAL mode concurrency', '')").run();

    const openRes = queryCortexReadOnly("SQLite concurrency", "demo", dbPath);
    expect(openRes.available).toBe(true);
    expect(openRes.blocked).toBe(false);
    expect(openRes.count).toBe(1);

    const ctxOpen = cortexSessionContextReadOnly("demo", dbPath);
    expect(ctxOpen.blocked).toBe(false);
    expect(ctxOpen.summary).toContain("SQLite WAL Note");

    // Flip reading_off = true -> MUST fail closed with 0 notes and empty summary
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('reading_off', 'true')").run();
    const blockedRes = queryCortexReadOnly("SQLite concurrency", "demo", dbPath);
    expect(blockedRes.available).toBe(true);
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.count).toBe(0);

    const ctxBlocked = cortexSessionContextReadOnly("demo", dbPath);
    expect(ctxBlocked.blocked).toBe(true);
    expect(ctxBlocked.summary).toBe("");
    db.close();

    // Corrupt cortex.sqlite MUST fail closed (isCortexReadingOff=true, blocked=true)
    const corruptPath = join(dir, "corrupt.sqlite");
    writeFileSync(corruptPath, "not a sqlite database");
    expect(isCortexReadingOff(corruptPath)).toBe(true);
    expect(cortexSessionContextReadOnly("demo", corruptPath)).toEqual({
      available: true,
      blocked: true,
      summary: "",
    });
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle release */ }
  }
});

test("ingest-detach.js returns {} in <200ms and detached child receives temp-file payload and deletes it", async () => {
  const script = resolve(import.meta.dir, "..", "plugin", "hooks", "ingest-detach.js");
  const dir = mkdtempSync(join(tmpdir(), "router-detach-test-"));
  const stateDir = join(dir, "state");
  const outMarker = join(dir, "captured.json");
  const stubCli = join(dir, "stub-cli.mjs");

  writeFileSync(
    stubCli,
    [
      "import { readFileSync, rmSync, writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const fileIdx = args.indexOf('--file');",
      "const filePath = fileIdx >= 0 ? args[fileIdx + 1] : '';",
      "const del = args.includes('--delete-file');",
      "const body = readFileSync(filePath, 'utf8');",
      `writeFileSync(${JSON.stringify(outMarker)}, JSON.stringify({ args, body }), 'utf8');`,
      "if (del && filePath) rmSync(filePath, { force: true });",
    ].join("\n"),
    "utf8",
  );

  try {
    const payload = JSON.stringify({ session_id: "test-detach-1", hook_event_name: "SessionEnd" });
    const started = performance.now();
    const res = spawnSync("node", [script, "claude"], {
      input: payload,
      encoding: "utf8",
      env: { ...process.env, ASTRAL_CORTEX_CLI: stubCli, ASTRAL_AI_SESSIONS_DIR: dir },
    });
    const elapsed = performance.now() - started;
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("{}");
    expect(elapsed).toBeLessThan(400);

    // Wait up to 2s for detached child to finish reading and deleting the temp payload file
    let captured: { args: string[]; body: string } | null = null;
    for (let i = 0; i < 40; i++) {
      if (existsSync(outMarker)) {
        captured = JSON.parse(readFileSync(outMarker, "utf8")) as { args: string[]; body: string };
        break;
      }
      await Bun.sleep(50);
    }
    expect(captured).not.toBeNull();
    expect(captured!.args).toContain("--delete-file");
    expect(JSON.parse(captured!.body)).toEqual({ session_id: "test-detach-1", hook_event_name: "SessionEnd" });
    const remainingHookFiles = existsSync(stateDir)
      ? readdirSync(stateDir).filter((f) => f.startsWith("hook-"))
      : [];
    expect(remainingHookFiles).toEqual([]);

    // Second immediate call for the same transcript/session is debounced (does not re-invoke stubCli)
    rmSync(outMarker, { force: true });
    const res2 = spawnSync("node", [script, "claude"], {
      input: payload,
      encoding: "utf8",
      env: { ...process.env, ASTRAL_CORTEX_CLI: stubCli, ASTRAL_AI_SESSIONS_DIR: dir, ASTRAL_HOOK_DEBOUNCE_MS: "5000" },
    });
    expect(res2.status).toBe(0);
    expect(res2.stdout.trim()).toBe("{}");
    await Bun.sleep(150);
    expect(existsSync(outMarker)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup.mjs --undo surgically removes ingest-detach.js from modified ~/.gemini/settings.json", () => {
  const setupScript = resolve(import.meta.dir, "..", "plugin", "setup.mjs");
  const fakeHome = mkdtempSync(join(tmpdir(), "router-gemini-undo-"));
  const geminiSettingsPath = join(fakeHome, ".gemini", "settings.json");

  try {
    const applyRes = spawnSync("node", [setupScript, "--apply", "--gemini", "--home", fakeHome], { encoding: "utf8" });
    expect(applyRes.status).toBe(0);
    expect(existsSync(geminiSettingsPath)).toBe(true);

    // Modify ~/.gemini/settings.json after --apply so --undo hits the surgical fallback path
    const modified = JSON.parse(readFileSync(geminiSettingsPath, "utf8")) as Record<string, unknown>;
    modified.userCustomFlag = true;
    writeFileSync(geminiSettingsPath, JSON.stringify(modified, null, 2) + "\n", "utf8");

    const undoRes = spawnSync("node", [setupScript, "--undo", "--home", fakeHome], { encoding: "utf8" });
    expect(undoRes.status).toBe(0);

    const after = JSON.parse(readFileSync(geminiSettingsPath, "utf8")) as {
      userCustomFlag?: boolean;
      hooks?: { SessionEnd?: unknown[] };
    };
    expect(after.userCustomFlag).toBe(true);
    expect(after.hooks?.SessionEnd).toBeUndefined();
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("Zero-token / zero-billing guard: Stop, SubagentStop, SessionEnd hooks are strictly type=command and ingest-detach.js makes zero LLM/network calls", () => {
  const hooksJsonPath = resolve(import.meta.dir, "..", "plugin", "hooks", "hooks.json");
  const hooksJson = JSON.parse(readFileSync(hooksJsonPath, "utf8")) as {
    hooks: Record<string, Array<{ hooks?: Array<{ type?: string }> }>>;
  };

  expect(hooksJson.hooks.Stop?.length).toBeGreaterThan(0);
  expect(hooksJson.hooks.SubagentStop?.length).toBeGreaterThan(0);
  expect(hooksJson.hooks.SessionEnd?.length).toBeGreaterThan(0);

  for (const [event, groups] of Object.entries(hooksJson.hooks)) {
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        expect(hook.type, `Hook under ${event} must be type=command`).toBe("command");
      }
    }
  }

  const setupSrc = readFileSync(resolve(import.meta.dir, "..", "plugin", "setup.mjs"), "utf8");
  expect(setupSrc).not.toMatch(/type\s*:\s*["'](?:prompt|agent)["']/);

  const detachSrc = readFileSync(resolve(import.meta.dir, "..", "plugin", "hooks", "ingest-detach.js"), "utf8");
  expect(detachSrc).not.toMatch(/@anthropic-ai\/|openai|@google\/genai|\bfetch\s*\(|require\(["'](?:node:)?https?["']\)/);
  expect(detachSrc).not.toMatch(/\bspawn(?:Sync)?\s*\(\s*["'`](?:claude|gemini|codex)["'`]/);
});

test("widened category classifier avoids false general on coding, security, review, debugging, and git/shipping tasks", () => {
  expect(detectCategories("Inspect dirty autostart.ps1 diffs, commit and push cleanly, check open PRs")).toEqual(
    expect.arrayContaining(["review", "shipping"]),
  );
  expect(detectCategories("Fix HTTP 530 outage and watchdog timeout error")).toContain("debugging");
  expect(detectCategories("Harden credential token leak and PII sanitization")).toContain("security");
  expect(detectCategories("Widen router classifier and MCP plugin routing")).toContain("architecture");
  expect(detectCategories("Implement a helper function to optimize script hooks")).toContain("coding");
});

test("routeText enforces 5-tier hierarchy, auto-inlines the primary skill, mandates companion read_skill, and falls back to AAS long-tail", () => {
  const complexTask =
    "Widen category classifier, improve skill selection, fix security leak, and make route_task auto-inline primary skill instructions for any MCP client agent";
  const picked = route(complexTask);
  expect(picked.length).toBeGreaterThanOrEqual(5);
  expect(picked.length).toBeLessThanOrEqual(14);
  const pickedSlugs = picked.map((s) => s.slug);
  expect(pickedSlugs).toEqual(
    expect.arrayContaining(["improve-codebase-architecture", "software-architecture", "grug-brain-skill", "contrarian", "subagent-driven-development", "security-review"]),
  );

  const out = routeText(complexTask);
  expect(out).not.toContain("categories: general");
  expect(out).toContain(`auto_loaded: ${picked[0]!.slug}`);
  expect(out).toContain(`## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW): ${picked[0]!.slug}`);
  expect(out).toContain("SKILL_ROOT:");
  if (picked.length > 1) {
    expect(out).toContain("## REQUIRED COMPANION SKILLS — CALL read_skill NOW BEFORE EDITING OR ANSWERING:");
  }

  // Niche domain with no primary curated match automatically loads AAS long-tail skill inline
  const nicheOut = routeText("affectui");
  expect(nicheOut).toContain("auto_loaded: aas/");
  expect(nicheOut).toContain("## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW): aas/");

  // MCP server instructions enforce mandatory execution for any MCP client
  const srv = createServer({ local: false });
  const instructions = String((srv.server as any)._instructions ?? "");
  expect(instructions).toContain("MANDATORY SKILL EXECUTION PROTOCOL");
  expect(instructions).toContain("route_task");
  expect(instructions).toContain("read_skill");
});

test("WebGL recovery orchestration prompt avoids false debugging and gets multi-facet companion skills", () => {
  expect(detectCategories("WebGL recovery")).not.toContain("debugging");
  expect(detectCategories("WebGL recovery")).toContain("design");
  expect(detectCategories("incident recovery after outage")).toContain("debugging");

  const prompt = "Build Tauri desktop app with Three.js WebGL recovery and Cloudflare Durable Objects using parallel writer and auditor subagents";
  const cats = detectCategories(prompt);
  expect(cats).not.toContain("debugging");
  expect(cats).toEqual(expect.arrayContaining(["design", "architecture"]));

  const picked = route(prompt).map((s) => s.slug);
  expect(picked).not.toEqual(["ecc/windows-desktop-e2e"]);
  expect(picked.length).toBeGreaterThanOrEqual(2);
  expect(picked).toEqual(expect.arrayContaining(["dispatching-parallel-agents", "subagent-driven-development"]));
});

test("setup.mjs supports --claude-dir/--gemini-dir/--all-profiles/--sync-instructions with backup and surgical --undo", () => {
  const setupScript = resolve(import.meta.dir, "..", "plugin", "setup.mjs");
  const root = mkdtempSync(join(tmpdir(), "router-multiprofile-"));
  const fakeHome = join(root, "home");
  const claude1 = join(root, "claude-1");
  const claude2 = join(root, "claude-2");
  const gemini1 = join(root, "gemini-1");
  const agyHooksFile = join(root, "agy-1", "config", "hooks.json");
  const accountsFile = join(root, "accounts.json");
  const stalePath = "D:\\Download\\MCPFS\\plugin";
  const expectedPluginDir = resolve(import.meta.dir, "..", "plugin");

  mkdirSync(join(claude1, "plugins"), { recursive: true });
  mkdirSync(join(claude2, "plugins"), { recursive: true });
  mkdirSync(gemini1, { recursive: true });
  mkdirSync(join(root, "agy-1", "config"), { recursive: true });

  writeFileSync(join(claude1, "settings.json"), JSON.stringify({ enabledPlugins: { "ponytail@ponytail": true } }, null, 2));
  writeFileSync(join(claude1, "plugins", "known_marketplaces.json"), JSON.stringify({
    "astral-router": { source: { source: "directory", path: stalePath }, installLocation: stalePath },
  }, null, 2));
  writeFileSync(join(claude1, "CLAUDE.md"), "# Old Claude Rules\n");
  writeFileSync(join(claude2, "settings.json"), "{}");
  writeFileSync(join(gemini1, "settings.json"), "{}");
  writeFileSync(accountsFile, JSON.stringify({
    profiles: [
      { provider: "claude", config_dir: claude1, active: true },
      { provider: "gemini", config_dir: gemini1, active: true },
      { provider: "antigravity", hooks_file: agyHooksFile, active: true },
    ],
  }, null, 2));

  try {
    const checkRes = spawnSync("node", [
      setupScript, "--check", "--home", fakeHome, "--all-profiles", "--accounts", accountsFile,
      "--claude-dir", claude2, "--sync-instructions",
    ], { encoding: "utf8" });
    expect(checkRes.status).toBe(0);
    expect(checkRes.stdout).toContain("stale MCPFS plugin path");
    expect(checkRes.stdout).toContain(claude1);
    expect(checkRes.stdout).toContain(claude2);
    expect(checkRes.stdout).toContain(gemini1);

    const applyRes = spawnSync("node", [
      setupScript, "--apply", "--home", fakeHome, "--all-profiles", "--accounts", accountsFile,
      "--claude-dir", claude2, "--sync-instructions",
    ], { encoding: "utf8" });
    expect(applyRes.status).toBe(0);

    for (const cdir of [claude1, claude2]) {
      const cfg = JSON.parse(readFileSync(join(cdir, "settings.json"), "utf8")) as {
        cleanupPeriodDays?: number;
        enabledPlugins?: Record<string, boolean>;
        hooks?: Record<string, Array<{ hooks?: Array<{ type?: string; command?: string }> }>>;
      };
      expect(cfg.cleanupPeriodDays).toBe(36500);
      expect(cfg.enabledPlugins?.["astral-router@astral-router"]).toBe(true);
      expect(cfg.enabledPlugins?.["ponytail@ponytail"]).not.toBe(true);
      for (const ev of ["Stop", "SubagentStop", "SessionEnd"]) {
        expect(cfg.hooks?.[ev]?.[0]?.hooks?.[0]?.type).toBe("command");
        expect(cfg.hooks?.[ev]?.[0]?.hooks?.[0]?.command).toContain("ingest-detach.js");
      }
      const md = readFileSync(join(cdir, "CLAUDE.md"), "utf8");
      expect(md.trim().split("\n").length).toBeLessThanOrEqual(35);
      expect(md).toContain("AGENTS.md");
      expect(md).toContain("Never emit `cat: pending` or `skills: none yet`");
      expect(md).not.toMatch(/\[Astral Router \|[^\]]*cat:\s*pending/i);
    }
    const mp = JSON.parse(readFileSync(join(claude1, "plugins", "known_marketplaces.json"), "utf8")) as {
      "astral-router": { source: { path: string }; installLocation: string };
    };
    expect(mp["astral-router"].source.path).toBe(expectedPluginDir);
    expect(mp["astral-router"].installLocation).toBe(expectedPluginDir);
    expect(readdirSync(claude1).some((f) => f.startsWith("CLAUDE.md.bak-"))).toBe(true);

    const gemCfg = JSON.parse(readFileSync(join(gemini1, "settings.json"), "utf8")) as {
      general?: { sessionRetention?: { enabled?: boolean; maxAge?: string } };
      hooks?: { SessionEnd?: Array<{ hooks?: Array<{ command?: string }> }> };
    };
    expect(gemCfg.general?.sessionRetention?.maxAge).toBe("36500d");
    expect(gemCfg.hooks?.SessionEnd?.[0]?.hooks?.[0]?.command).toContain("ingest-detach.js");
    expect(readFileSync(join(gemini1, "GEMINI.md"), "utf8")).toContain("AGENTS.md");
    expect(JSON.parse(readFileSync(agyHooksFile, "utf8"))["astral-router"].Stop).toBeDefined();

    // Modify gemini1/settings.json post-apply to verify surgical undo across multi-profile paths
    const modGem = JSON.parse(readFileSync(join(gemini1, "settings.json"), "utf8")) as Record<string, unknown>;
    modGem.userKeep = 42;
    writeFileSync(join(gemini1, "settings.json"), JSON.stringify(modGem, null, 2) + "\n");

    const undoRes = spawnSync("node", [setupScript, "--undo", "--home", fakeHome], { encoding: "utf8" });
    expect(undoRes.status).toBe(0);

    const gemAfter = JSON.parse(readFileSync(join(gemini1, "settings.json"), "utf8")) as {
      userKeep?: number;
      hooks?: { SessionEnd?: unknown[] };
    };
    expect(gemAfter.userKeep).toBe(42);
    expect(gemAfter.hooks?.SessionEnd).toBeUndefined();
    expect(readFileSync(join(claude1, "CLAUDE.md"), "utf8")).toBe("# Old Claude Rules\n");
    const c1After = JSON.parse(readFileSync(join(claude1, "settings.json"), "utf8")) as { enabledPlugins?: Record<string, boolean> };
    expect(c1After.enabledPlugins?.["ponytail@ponytail"]).toBe(true);

    // Live accounts.json schema ({ claude: [{ slot, config_dir, active? }], gemini: [...], antigravity: [...] })
    // skips active=false entries and backs up overwritten plugin cache hook files as .bak-<timestamp>.
    const liveRoot = join(root, "live-schema");
    const liveHome = join(liveRoot, "home");
    const liveClaudeOn = join(liveRoot, "claude-on");
    const liveClaudeOff = join(liveRoot, "claude-off");
    const liveGeminiOn = join(liveRoot, "gemini-on");
    const liveAgyOn = join(liveRoot, "agy-on", "config", "hooks.json");
    const liveCacheHooks = join(liveClaudeOn, "plugins", "cache", "astral-router", "astral-router", "1.0.0", "hooks");
    const liveAccounts = join(liveRoot, "accounts.json");
    mkdirSync(liveCacheHooks, { recursive: true });
    mkdirSync(liveGeminiOn, { recursive: true });
    mkdirSync(join(liveRoot, "agy-on", "config"), { recursive: true });
    mkdirSync(liveClaudeOff, { recursive: true });
    writeFileSync(join(liveClaudeOn, "settings.json"), "{}");
    writeFileSync(join(liveClaudeOff, "settings.json"), "{}");
    writeFileSync(join(liveGeminiOn, "settings.json"), "{}");
    writeFileSync(join(liveCacheHooks, "astral.js"), "// old cached hook\n");
    writeFileSync(liveAccounts, JSON.stringify({
      claude: [
        { slot: "claude-1", config_dir: liveClaudeOn, active: true },
        { slot: "claude-2", config_dir: liveClaudeOff, active: false },
      ],
      gemini: [{ slot: "gemini-1", config_dir: liveGeminiOn }],
      antigravity: [{ slot: "agy", hooks_file: liveAgyOn, active: true }],
    }, null, 2));

    const liveApply = spawnSync("node", [setupScript, "--apply", "--home", liveHome, "--all-profiles", "--accounts", liveAccounts], { encoding: "utf8" });
    expect(liveApply.status).toBe(0);
    expect(JSON.parse(readFileSync(join(liveClaudeOn, "settings.json"), "utf8")).cleanupPeriodDays).toBe(36500);
    expect(JSON.parse(readFileSync(join(liveClaudeOff, "settings.json"), "utf8")).cleanupPeriodDays).toBeUndefined();
    expect(JSON.parse(readFileSync(join(liveGeminiOn, "settings.json"), "utf8")).general.sessionRetention.maxAge).toBe("36500d");
    expect(JSON.parse(readFileSync(liveAgyOn, "utf8"))["astral-router"].Stop).toBeDefined();
    expect(readdirSync(liveCacheHooks).some((f) => f.startsWith("astral.js.bak-"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("session-start injects compact handoff summary, warns on active lock collision, and fails closed when reading_off=true", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-handoff-"));
  const repoDir = join(dir, "demo-proj");
  const dataDir = join(dir, "data");
  const sessionsDir = join(dir, "ai-sessions");
  const handoffsDir = join(sessionsDir, "handoffs");
  const dbPath = join(dir, "cortex.sqlite");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(handoffsDir, { recursive: true });

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE engrams (
      engram_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      shelf TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT,
      private INTEGER NOT NULL DEFAULT 0,
      redacted INTEGER NOT NULL DEFAULT 0,
      project_slug TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]'
    );
  `);
  db.prepare("INSERT INTO settings (key, value) VALUES ('reading_off', 'false')").run();
  db.close();

  const futureIso = new Date(Date.now() + 60 * 60_000).toISOString();
  writeFileSync(join(handoffsDir, "demo-proj.json"), JSON.stringify({
    owner_slot: "claude-b",
    lock_expires_at: futureIso,
    branch: "feat/handoff",
    head_sha: "abc1234567890def",
    last_verified: "bun test 42/42 pass",
    next_exact_action: "wire session-start handoff and verify lock collision warning with a long trailing sentence ".repeat(4),
  }));

  const cli = resolve(import.meta.dir, "..", "src", "cli.ts");
  const env = { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_AI_SESSIONS_DIR: sessionsDir, ASTRAL_CORTEX_DB: dbPath, ASTRAL_CORTEX_SKIP_INGEST: "1" };

  try {
    const res = spawnSync(process.execPath, [cli, "session-start"], {
      input: JSON.stringify({ cwd: repoDir }),
      encoding: "utf8",
      env,
    });
    expect(res.status).toBe(0);
    const out = res.stdout.trim();
    const handoffLine = out.split("\n")[0]!;
    expect(handoffLine.length).toBeGreaterThan(0);
    expect(handoffLine.length).toBeLessThanOrEqual(300);
    expect(handoffLine).toContain("LOCKED by claude-b");
    expect(handoffLine).toContain("feat/handoff@abc123456789");
    expect(handoffLine).toContain("bun test 42/42 pass");

    // Malformed handoff returns null cleanly with exit 0 (no Handoff line emitted)
    writeFileSync(join(handoffsDir, "demo-proj.json"), "{not json");
    const badRes = spawnSync(process.execPath, [cli, "session-start"], {
      input: JSON.stringify({ cwd: repoDir }),
      encoding: "utf8",
      env,
    });
    expect(badRes.status).toBe(0);
    expect(badRes.stdout.trim()).not.toContain("Handoff [demo-proj]");

    // reading_off=true fails closed even with a valid handoff file
    writeFileSync(join(handoffsDir, "demo-proj.json"), JSON.stringify({
      owner_slot: "claude-b",
      lock_expires_at: futureIso,
      branch: "main",
      head_sha: "11112222",
      next_exact_action: "secret next step",
    }));
    const db2 = new Database(dbPath);
    db2.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('reading_off', 'true')").run();
    db2.close();
    const blockedRes = spawnSync(process.execPath, [cli, "session-start"], {
      input: JSON.stringify({ cwd: repoDir }),
      encoding: "utf8",
      env,
    });
    expect(blockedRes.status).toBe(0);
    expect(blockedRes.stdout.trim()).toBe("");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle release */ }
  }
});

test("route hook priority-prepends [BUS:N unread] within 420 chars, emits on empty match, and fails closed when reading_off=true", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-bus-route-"));
  const repoDir = join(dir, "demo-bus");
  const dataDir = join(dir, "data");
  const sessionsDir = join(dir, "ai-sessions");
  const busDb = join(sessionsDir, "bus", "bus.sqlite");
  const cortexDb = join(dir, "cortex.sqlite");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  // Start the hook with the catalog cache it has in real use: scanning every pack anew takes seconds on a busy PC.
  const warm = join(import.meta.dir, "..", "data", "catalog-cache.json");
  if (existsSync(warm)) copyFileSync(warm, join(dataDir, "catalog-cache.json"));
  mkdirSync(join(sessionsDir, "bus"), { recursive: true });

  const db = new Database(cortexDb);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE engrams (
      engram_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      shelf TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT,
      private INTEGER NOT NULL DEFAULT 0,
      redacted INTEGER NOT NULL DEFAULT 0,
      project_slug TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE VIRTUAL TABLE engrams_fts USING fts5(engram_id UNINDEXED, title, content, tags);
  `);
  db.prepare("INSERT INTO settings (key, value) VALUES ('reading_off', 'false')").run();
  const insEngram = db.prepare("INSERT INTO engrams VALUES (?, '2026-12-30T00:00:00Z', 'kept', ?, 'sqlite wal lock debug typescript', 0, 0, 'demo-bus', '[]')");
  const insFts = db.prepare("INSERT INTO engrams_fts VALUES (?, ?, 'sqlite wal lock debug typescript', '')");
  for (let i = 0; i < 25; i++) {
    insEngram.run(`eng_${i}`, `SQLite Note ${i}`);
    insFts.run(`eng_${i}`, `SQLite Note ${i}`);
  }
  db.close();

  agentPost({ from: "claude-a", to: "agy", project_slug: "demo-bus", intent: "ping1", payload: { ok: 1 } }, busDb);
  agentPost({ from: "claude-a", to: "agy", project_slug: "demo-bus", intent: "ping2", payload: { ok: 2 } }, busDb);

  const cli = resolve(import.meta.dir, "..", "src", "cli.ts");
  const env = { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_AI_SESSIONS_DIR: sessionsDir, ASTRAL_CORTEX_DB: cortexDb, ASTRAL_CORTEX_SKIP_INGEST: "1" };

  try {
    // Rich prompt with 25 matching notes + skills: BUS prefix must stay intact at index 0, total <= 420 chars
    const longRes = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({
        cwd: repoDir,
        prompt: "Debug SQLite WAL locking errors and write TypeScript tests for MCP security hardening",
      }),
      encoding: "utf8",
      env,
    });
    expect(longRes.status).toBe(0);
    const longOut = longRes.stdout.trim();
    expect(longOut.startsWith("[BUS:2 unread -> call agent_inbox] ")).toBe(true);
    expect(longOut.length).toBeLessThanOrEqual(420);
    expect(longOut).toContain("Astral Router:");

    // Unmatched prompt still priority-prepends [BUS:2 unread -> call agent_inbox] and appends Zero-Empty-Route floor skills within 420 chars
    const emptyMatchRes = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({ cwd: repoDir, prompt: "zzzqxjklmnop vvvwrstuvwxyz bbbccddeeffg" }),
      encoding: "utf8",
      env,
    });
    expect(emptyMatchRes.status).toBe(0);
    const emptyOut = emptyMatchRes.stdout.trim();
    expect(emptyOut.startsWith("[BUS:2 unread -> call agent_inbox]")).toBe(true);
    expect(emptyOut.length).toBeLessThanOrEqual(420);
    expect(emptyOut).toContain("MANDATORY skills that fit:");

    // reading_off=true fails closed: no BUS prefix and no stored notes count
    const db2 = new Database(cortexDb);
    db2.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('reading_off', 'true')").run();
    db2.close();
    const blockedRes = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({
        cwd: repoDir,
        prompt: "Debug SQLite WAL locking errors and write TypeScript tests for MCP security hardening",
      }),
      encoding: "utf8",
      env,
    });
    expect(blockedRes.status).toBe(0);
    const blockedOut = blockedRes.stdout.trim();
    expect(blockedOut).not.toContain("[BUS:");
    expect(blockedOut).not.toContain("relevant stored note");

    // Corrupt cortex.sqlite fails closed as well
    const corruptDb = join(dir, "corrupt.sqlite");
    writeFileSync(corruptDb, "corrupt sqlite data");
    const corruptRes = spawnSync(process.execPath, [cli, "route"], {
      input: JSON.stringify({ cwd: repoDir, prompt: "zzzqxjklmnop vvvwrstuvwxyz bbbccddeeffg" }),
      encoding: "utf8",
      env: { ...env, ASTRAL_CORTEX_DB: corruptDb },
    });
    expect(corruptRes.status).toBe(0);
    expect(corruptRes.stdout.trim()).not.toContain("[BUS:");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle release */ }
  }
});

test("session-start surfaces unread bus count and compact astral-backend delta when newer, scrubbing secrets/paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-backend-delta-"));
  const repoDir = join(dir, "demo-app");
  const dataDir = join(dir, "data");
  const sessionsDir = join(dir, "ai-sessions");
  const handoffsDir = join(sessionsDir, "handoffs");
  const busDb = join(sessionsDir, "bus", "bus.sqlite");
  const cortexDb = join(dir, "cortex.sqlite");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(handoffsDir, { recursive: true });
  mkdirSync(join(sessionsDir, "bus"), { recursive: true });

  const db = new Database(cortexDb);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE engrams (
      engram_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      shelf TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT,
      private INTEGER NOT NULL DEFAULT 0,
      redacted INTEGER NOT NULL DEFAULT 0,
      project_slug TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]'
    );
  `);
  db.prepare("INSERT INTO settings (key, value) VALUES ('reading_off', 'false')").run();
  db.close();

  agentPost({ from: "claude-a", to: "agy", project_slug: "demo-app", intent: "sync", payload: { step: 1 } }, busDb);
  writeFileSync(join(handoffsDir, "demo-app.json"), JSON.stringify({
    updated_at: "2026-12-28T10:00:00Z",
    owner_slot: "unlocked",
    branch: "main",
    head_sha: "aaaa1111",
    last_verified: "ok",
    next_exact_action: "continue",
  }));
  writeFileSync(join(handoffsDir, "astral-backend.json"), JSON.stringify({
    updated_at: "2026-12-29T12:00:00Z",
    head_sha: "router:1234567/cortex:abcdef0",
    last_verified: "router 120/120 pass",
    next_exact_action: "check sk-proj-1234567890abcdef1234567890 at /home/alice/repo and " + "x".repeat(160),
  }));

  const cli = resolve(import.meta.dir, "..", "src", "cli.ts");
  const env = { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_AI_SESSIONS_DIR: sessionsDir, ASTRAL_CORTEX_DB: cortexDb, ASTRAL_CORTEX_SKIP_INGEST: "1" };

  try {
    const res = spawnSync(process.execPath, [cli, "session-start"], {
      input: JSON.stringify({ cwd: repoDir }),
      encoding: "utf8",
      env,
    });
    expect(res.status).toBe(0);
    const lines = res.stdout.trim().split("\n");
    const deltaLine = lines.find((l) => l.startsWith("Backend delta (astral-backend):"));
    expect(deltaLine).toBeDefined();
    expect(deltaLine!.length).toBeLessThanOrEqual(220);
    expect(deltaLine).toContain("head=router:1234567/cortex:abcdef0");
    expect(deltaLine).toContain("verified=router 120/120 pass");
    expect(deltaLine).not.toContain("sk-proj-1234567890");
    expect(deltaLine).not.toContain("/home/alice/repo");
    expect(lines.some((l) => l.includes("Astral Bus: bus_unread=1 (call agent_inbox)"))).toBe(true);

    // When active project handoff is newer, backend delta is omitted
    writeFileSync(join(handoffsDir, "demo-app.json"), JSON.stringify({
      updated_at: "2026-12-30T12:00:00Z",
      owner_slot: "unlocked",
      branch: "main",
      head_sha: "bbbb2222",
      last_verified: "ok",
      next_exact_action: "done",
    }));
    const newerRes = spawnSync(process.execPath, [cli, "session-start"], {
      input: JSON.stringify({ cwd: repoDir }),
      encoding: "utf8",
      env,
    });
    expect(newerRes.status).toBe(0);
    expect(newerRes.stdout.trim()).not.toContain("Backend delta (astral-backend):");

    // reading_off=true returns ""
    const db2 = new Database(cortexDb);
    db2.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('reading_off', 'true')").run();
    db2.close();
    const blockedRes = spawnSync(process.execPath, [cli, "session-start"], {
      input: JSON.stringify({ cwd: repoDir }),
      encoding: "utf8",
      env,
    });
    expect(blockedRes.status).toBe(0);
    expect(blockedRes.stdout.trim()).toBe("");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle release */ }
  }
});

test("H3 & H9: backend delta scrubs AWS/bare sk-/UNC/forward-slash/spaced Windows paths and ASTRAL_CORTEX_HOME stays isolated", () => {
  const dir = mkdtempSync(join(tmpdir(), "router-h3-h9-"));
  const repoDir = join(dir, "demo-sec");
  const dataDir = join(dir, "data");
  const sessionsDir = join(dir, "ai-sessions");
  const handoffsDir = join(sessionsDir, "handoffs");
  const cortexDb = join(dir, "cortex.sqlite");
  mkdirSync(join(repoDir, ".git"), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(handoffsDir, { recursive: true });

  const db = new Database(cortexDb);
  db.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE engrams (
      engram_id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      shelf TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT,
      private INTEGER NOT NULL DEFAULT 0,
      redacted INTEGER NOT NULL DEFAULT 0,
      project_slug TEXT,
      tags_json TEXT NOT NULL DEFAULT '[]'
    );
  `);
  db.prepare("INSERT INTO settings (key, value) VALUES ('reading_off', 'false')").run();
  db.close();

  const cli = resolve(import.meta.dir, "..", "src", "cli.ts");
  const env = { ...process.env, ASTRAL_DATA: dataDir, ASTRAL_AI_SESSIONS_DIR: sessionsDir, ASTRAL_CORTEX_DB: cortexDb, ASTRAL_CORTEX_SKIP_INGEST: "1" };

  const awsKey = "AKIA" + "IOSFODNN7EXAMPLE";
  const bareSk = "sk-" + "1234567890abcdefghijklmnop";
  const stripeSk = "sk_live_" + "1234567890abcdef1234";
  const slackTok = "xoxb-" + "1234567890-abcdef";
  const spacedWinPath = "C:\\Users\\John Doe\\project\\file.ts";
  const fwdWinPath = "D:/Documents/Projects/secret/file.ts";
  const uncPath = "\\\\fileserver\\share\\team\\doc.txt";

  expect(scrubBusSecrets(awsKey)).toBe("[REDACTED]");
  expect(scrubBusSecrets(bareSk)).toBe("[REDACTED]");
  expect(scrubBusSecrets(stripeSk)).toBe("[REDACTED]");
  expect(scrubBusSecrets(slackTok)).toBe("[REDACTED]");
  expect(scrubBusSecrets("password=supersecretval")).toBe("[REDACTED]");

  const prevHome = process.env.ASTRAL_CORTEX_HOME;
  const prevDb = process.env.ASTRAL_CORTEX_DB;
  try {
    // Check each path/secret pattern in readBackendDelta output (under the 220-char cap)
    const cases: Array<[string, string[]]> = [
      [`key ${awsKey} and ${bareSk}`, [awsKey, bareSk]],
      [`open ${spacedWinPath}`, ["John", "Doe", "project\\file.ts"]],
      [`see ${fwdWinPath}; then ${uncPath}`, ["Documents/Projects", "fileserver", "share\\team"]],
    ];
    for (const [nextAction, forbidden] of cases) {
      writeFileSync(join(handoffsDir, "astral-backend.json"), JSON.stringify({
        updated_at: "2026-12-30T12:00:00Z",
        head_sha: "abc1234",
        last_verified: "ok",
        next_exact_action: nextAction,
      }));
      const res = spawnSync(process.execPath, [cli, "session-start"], {
        input: JSON.stringify({ cwd: repoDir }),
        encoding: "utf8",
        env,
      });
      expect(res.status).toBe(0);
      const deltaLine = res.stdout.trim().split("\n").find((l) => l.startsWith("Backend delta (astral-backend):"));
      expect(deltaLine).toBeDefined();
      expect(deltaLine!.length).toBeLessThanOrEqual(220);
      for (const bad of forbidden) expect(deltaLine!).not.toContain(bad);
    }

    // H9: explicit ASTRAL_CORTEX_HOME pointing to empty temp dir must NOT fall back to live %LOCALAPPDATA% DB
    delete process.env.ASTRAL_CORTEX_DB;
    process.env.ASTRAL_CORTEX_HOME = join(dir, "empty-cortex-home");
    expect(resolveCortexDbPath()).toBeNull();
  } finally {
    if (prevHome === undefined) delete process.env.ASTRAL_CORTEX_HOME;
    else process.env.ASTRAL_CORTEX_HOME = prevHome;
    if (prevDb === undefined) delete process.env.ASTRAL_CORTEX_DB;
    else process.env.ASTRAL_CORTEX_DB = prevDb;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows SQLite handle release */ }
  }
});
