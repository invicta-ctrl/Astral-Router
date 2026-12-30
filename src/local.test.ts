import { expect, test } from "bun:test";
import { createServer } from "../server";

const tools = (local: boolean) => Object.keys((createServer({ local }) as any)._registeredTools).sort();
const REMOTE_SAFE = ["fs_list", "lookup_ref", "read_skill", "route_task", "routing_stats", "search_longtail", "verify_math"];
const LOCAL_ONLY = [
  "agent_inbox", "agent_post", "agent_reply", "artifact_register",
  "call_bundled_tool", "list_bundled_tools",
  "memory_checkpoint", "memory_delete", "memory_save", "memory_search",
  "pack_status", "project_context",
];

test("over authenticated HTTP: skills, network-wide learning, and verify_math by default; full suite when ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE=1", () => {
  const prev = process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE;
  try {
    process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE = "0";
    expect(tools(false)).toEqual(REMOTE_SAFE);
    expect(tools(false)).not.toContain("call_bundled_tool");

    process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE = "1";
    expect(tools(false)).toEqual([...REMOTE_SAFE, ...LOCAL_ONLY].sort());
    expect(tools(false)).toContain("call_bundled_tool");
    expect(tools(false)).toContain("agent_post");
  } finally {
    if (prev === undefined) delete process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE;
    else process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE = prev;
  }
});
test("on this PC: adds local bundled proxy, inter-agent bus, and project memory tools", () => {
  expect(tools(true)).toEqual([...REMOTE_SAFE, ...LOCAL_ONLY].sort());
  expect(tools(true)).toHaveLength(19);
});
