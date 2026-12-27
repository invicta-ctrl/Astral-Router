import { expect, test } from "bun:test";
import { createServer } from "../server";

const tools = (local: boolean) => Object.keys((createServer({ local }) as any)._registeredTools).sort();
const BASE = ["call_bundled_tool", "fs_list", "list_bundled_tools", "lookup_ref", "pack_status", "read_skill", "route_task", "routing_stats", "search_longtail"];

test("over authenticated HTTP: skills, bundled proxy (including astral-bridge), and network-wide learning", () => {
  expect(tools(false)).toEqual(BASE);
});
test("on this PC: adds local project memory tools as well", () => {
  expect(tools(true)).toEqual([...BASE, "memory_delete", "memory_save", "memory_search", "project_context"].sort());
  expect(tools(true)).toHaveLength(13);
});
