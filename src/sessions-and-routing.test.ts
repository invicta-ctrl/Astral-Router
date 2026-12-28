import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { routeText } from "./router";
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

test("ingest-detach.js returns {} on stdout and exits 0 in <200ms", () => {
  const script = resolve(import.meta.dir, "..", "plugin", "hooks", "ingest-detach.js");
  const started = performance.now();
  const res = spawnSync("node", [script, "claude"], {
    input: JSON.stringify({ session_id: "test-detach-1", hook_event_name: "SessionEnd" }),
    encoding: "utf8",
    env: { ...process.env, ASTRAL_CORTEX_CLI: "__nonexistent_for_latency_test__" },
  });
  const elapsed = performance.now() - started;
  expect(res.status).toBe(0);
  expect(res.stdout.trim()).toBe("{}");
  expect(elapsed).toBeLessThan(200);
});

test("Zero-token / zero-billing guard: hooks are strictly type=command and ingest-detach.js makes zero LLM/network calls", () => {
  const hooksJsonPath = resolve(import.meta.dir, "..", "plugin", "hooks", "hooks.json");
  const hooksJson = JSON.parse(readFileSync(hooksJsonPath, "utf8")) as {
    hooks: Record<string, Array<{ hooks?: Array<{ type?: string }> }>>;
  };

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
