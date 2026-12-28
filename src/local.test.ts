import { expect, test } from "bun:test";
import { createServer } from "../server";

const tools = (local: boolean) => Object.keys((createServer({ local }) as any)._registeredTools).sort();
const REMOTE_SAFE = ["fs_list", "lookup_ref", "read_skill", "route_task", "routing_stats", "search_longtail"];
const LOCAL_ONLY = ["call_bundled_tool", "list_bundled_tools", "memory_delete", "memory_save", "memory_search", "pack_status", "project_context"];

test("over authenticated HTTP: skills and network-wide learning only (call_bundled_tool strictly local stdio)", () => {
  expect(tools(false)).toEqual(REMOTE_SAFE);
  expect(tools(false)).not.toContain("call_bundled_tool");
});
test("on this PC: adds local bundled proxy and project memory tools", () => {
  expect(tools(true)).toEqual([...REMOTE_SAFE, ...LOCAL_ONLY].sort());
  expect(tools(true)).toHaveLength(13);
});
