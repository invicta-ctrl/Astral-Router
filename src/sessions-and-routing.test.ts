import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detectCategories, route, routeText } from "./router";
import { createServer } from "../server";
import { cortexSessionContextReadOnly, queryCortexReadOnly } from "./memory/cortex-readonly";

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
    expect(elapsed).toBeLessThan(200);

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

test("routeText caps picks at <=5, auto-inlines the primary skill, mandates companion read_skill, and falls back to AAS long-tail", () => {
  const complexTask =
    "Widen category classifier, improve skill selection, fix security leak, and make route_task auto-inline primary skill instructions for any MCP client agent";
  const picked = route(complexTask);
  expect(picked.length).toBeGreaterThan(0);
  expect(picked.length).toBeLessThanOrEqual(5);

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
