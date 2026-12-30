import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const __cortexDir = mkdtempSync(join(tmpdir(), "router-cortex-custom-test-"));
const __prevCortex = { home: process.env.ASTRAL_CORTEX_HOME, skip: process.env.ASTRAL_CORTEX_SKIP_INGEST };
process.env.ASTRAL_CORTEX_HOME = __cortexDir;
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
afterAll(() => {
  if (__prevCortex.home === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = __prevCortex.home;
  if (__prevCortex.skip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = __prevCortex.skip;
  rmSync(__cortexDir, { recursive: true, force: true });
});
import { McpServer } from "@modelcontextprotocol/server";
import { fsList, refresh } from "./catalog";
import { routeText } from "./router";
import { registerMemory } from "./memory/register";
import type { Manager } from "./proxy/manager";

test("custom pack auto-discovers dropped router/custom/<skill>/SKILL.md without packs.json edits", () => {
  const customSkillDir = join(import.meta.dir, "..", "custom", "zz-custom-probe-skill");
  mkdirSync(customSkillDir, { recursive: true });
  writeFileSync(
    join(customSkillDir, "SKILL.md"),
    [
      "---",
      "name: zz-custom-probe-skill",
      "description: Specialized xylophone calibration workflow for Astral custom pack verification.",
      "---",
      "# Custom Probe Skill",
      "Use this skill for xylophone calibration checks.",
    ].join("\n"),
    "utf8",
  );

  try {
    refresh();
    const listed = fsList("custom");
    expect(listed).toContain("zz-custom-probe-skill");
    const routed = routeText("xylophone calibration workflow");
    expect(routed).toContain("zz-custom-probe-skill");
  } finally {
    rmSync(customSkillDir, { recursive: true, force: true });
    refresh();
  }
});

test("fail-closed kill switch: READING_OFF and WRITING_OFF short-circuit with zero fallback", async () => {
  const prevDisabled = process.env.ASTRAL_CORTEX_DISABLED;
  delete process.env.ASTRAL_CORTEX_DISABLED;

  let deniedError = "READING_OFF";
  const mockManager: Manager = {
    async use(_name, fn) {
      const fakeClient = {
        async callTool() {
          return {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: deniedError, message: `Blocked: ${deniedError}` }) }],
          };
        },
      };
      return fn(fakeClient as never, {} as never);
    },
    status: () => [],
    stopAll: async () => {},
  };

  const server = new McpServer({ name: "test-router", version: "1.0.0" });
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>>();
  const origRegister = server.registerTool.bind(server);
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: unknown,
    cb: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>,
  ) => {
    handlers.set(name, cb);
    return origRegister(name, config as never, cb as never);
  }) as unknown as typeof server.registerTool;

  registerMemory(server, mockManager);

  try {
    deniedError = "READING_OFF";
    const searchRes = await handlers.get("memory_search")!({ query: "anything", limit: 5 });
    expect(searchRes.isError).toBe(true);
    expect(searchRes.content[0]!.text).toContain("READING_OFF");

    deniedError = "WRITING_OFF";
    const saveRes = await handlers.get("memory_save")!({
      scope: "global",
      kind: "decision",
      title: "Should not fallback",
      content: "Must be blocked fail-closed",
    });
    expect(saveRes.isError).toBe(true);
    expect(saveRes.content[0]!.text).toContain("WRITING_OFF");

    deniedError = "PERMISSION_DENIED";
    const permRes = await handlers.get("memory_search")!({ query: "anything", limit: 5 });
    expect(permRes.isError).toBe(true);
    expect(permRes.content[0]!.text).toContain("PERMISSION_DENIED");
  } finally {
    if (prevDisabled !== undefined) process.env.ASTRAL_CORTEX_DISABLED = prevDisabled;
  }
});

test("zero split memory.db: when Cortex manager is active and unreachable, memory_save fails closed", async () => {
  const prevDisabled = process.env.ASTRAL_CORTEX_DISABLED;
  const prevDb = process.env.ASTRAL_CORTEX_DB;
  delete process.env.ASTRAL_CORTEX_DISABLED;
  process.env.ASTRAL_CORTEX_DB = join(import.meta.dir, "__nonexistent_cortex_test.sqlite");

  const unavailableManager: Manager = {
    async use() {
      throw new Error("cortex process offline");
    },
    status: () => [],
    stopAll: async () => {},
  };

  const server = new McpServer({ name: "test-router-nosplit", version: "1.0.0" });
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>>();
  const origRegister = server.registerTool.bind(server);
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: unknown,
    cb: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>,
  ) => {
    handlers.set(name, cb);
    return origRegister(name, config as never, cb as never);
  }) as unknown as typeof server.registerTool;

  registerMemory(server, unavailableManager);

  try {
    const saveRes = await handlers.get("memory_save")!({
      scope: "global",
      kind: "decision",
      title: "Must not split",
      content: "Must fail closed without writing to legacy memory.db",
    });
    expect(saveRes.isError).toBe(true);
    expect(saveRes.content[0]!.text).toContain("fail-closed");

    const delRes = await handlers.get("memory_delete")!({ id: 1 });
    expect(delRes.isError).toBe(true);
    expect(delRes.content[0]!.text).toContain("fail-closed");

    const ctxRes = await handlers.get("project_context")!({ cwd: join(import.meta.dir, "..") });
    expect(ctxRes.isError).toBe(true);
    expect(ctxRes.content[0]!.text).toContain("fail-closed");
  } finally {
    if (prevDisabled !== undefined) process.env.ASTRAL_CORTEX_DISABLED = prevDisabled;
    if (prevDb !== undefined) process.env.ASTRAL_CORTEX_DB = prevDb;
    else delete process.env.ASTRAL_CORTEX_DB;
  }
});

test("registerMemory returns cortex.text when ok without parsed.data, forwards kind tag, and enforces remote fail-closed", async () => {
  const prevDisabled = process.env.ASTRAL_CORTEX_DISABLED;
  const prevRemote = process.env.ASTRAL_MEMORIA_MCP_URL;
  const origFetch = globalThis.fetch;
  delete process.env.ASTRAL_CORTEX_DISABLED;

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let mode: "plain-text" | "offline" = "plain-text";
  const mockManager: Manager = {
    async use(_name, fn) {
      const fakeClient = {
        async callTool(req: { name: string; arguments: Record<string, unknown> }) {
          if (mode === "offline") throw new Error("cortex offline");
          calls.push({ name: req.name, args: req.arguments });
          return { isError: false, content: [{ type: "text", text: "Plain Cortex response OK" }] };
        },
      };
      return fn(fakeClient as never, {} as never);
    },
    status: () => [],
    stopAll: async () => {},
  };

  const server = new McpServer({ name: "test-router-text", version: "1.0.0" });
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>>();
  const origRegister = server.registerTool.bind(server);
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: unknown,
    cb: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>,
  ) => {
    handlers.set(name, cb);
    return origRegister(name, config as never, cb as never);
  }) as unknown as typeof server.registerTool;

  registerMemory(server, mockManager);

  try {
    const savePlain = await handlers.get("memory_save")!({
      scope: "global",
      kind: "decision",
      title: "Plain text",
      content: "Returns text directly",
    });
    expect(savePlain.isError).toBeUndefined();
    expect(savePlain.content[0]!.text).toBe("Plain Cortex response OK");

    const searchPlain = await handlers.get("memory_search")!({ query: "plain", kind: "decision", limit: 5 });
    expect(searchPlain.isError).toBeUndefined();
    expect(searchPlain.content[0]!.text).toBe("Plain Cortex response OK");
    expect(calls.find((c) => c.name === "cortex_search")?.args.tag).toBe("decision");

    const prevCalls = calls.length;
    const ctxPlain = await handlers.get("project_context")!({ cwd: join(import.meta.dir, "..") });
    expect(ctxPlain.isError).toBeUndefined();
    expect(ctxPlain.content[0]!.text).toBe("Plain Cortex response OK");
    expect(calls.length).toBe(prevCalls + 1);
    expect(calls.at(-1)?.name).toBe("cortex_search");

    // Remote fallback forwards tags and fails closed on READING_OFF / WRITING_OFF
    mode = "offline";
    process.env.ASTRAL_MEMORIA_MCP_URL = "http://127.0.0.1:1/mock";
    let capturedBody: { params?: { arguments?: Record<string, unknown> } } | null = null;
    globalThis.fetch = (async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as { params?: { arguments?: Record<string, unknown> } };
      return new Response(
        JSON.stringify({
          result: {
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ ok: false, error: "WRITING_OFF", message: "Remote write disabled" }) }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const remoteBlocked = await handlers.get("memory_save")!({
      scope: "global",
      kind: "decision",
      title: "Remote blocked",
      content: "Check tags and fail-closed",
      tags: ["custom-tag"],
    });
    expect(remoteBlocked.isError).toBe(true);
    expect(remoteBlocked.content[0]!.text).toContain("WRITING_OFF");
    expect(capturedBody!.params!.arguments!.tags).toEqual(["custom-tag", "decision", "global"]);
  } finally {
    globalThis.fetch = origFetch;
    if (prevDisabled !== undefined) process.env.ASTRAL_CORTEX_DISABLED = prevDisabled;
    else delete process.env.ASTRAL_CORTEX_DISABLED;
    if (prevRemote !== undefined) process.env.ASTRAL_MEMORIA_MCP_URL = prevRemote;
    else delete process.env.ASTRAL_MEMORIA_MCP_URL;
  }
});
