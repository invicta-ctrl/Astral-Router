import { expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
    refresh(true);
    const listed = fsList("custom");
    expect(listed).toContain("zz-custom-probe-skill");
    const routed = routeText("xylophone calibration workflow");
    expect(routed).toContain("zz-custom-probe-skill");
  } finally {
    rmSync(customSkillDir, { recursive: true, force: true });
    refresh(true);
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
  }) as typeof server.registerTool;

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
  delete process.env.ASTRAL_CORTEX_DISABLED;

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
  }) as typeof server.registerTool;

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
  } finally {
    if (prevDisabled !== undefined) process.env.ASTRAL_CORTEX_DISABLED = prevDisabled;
  }
});
