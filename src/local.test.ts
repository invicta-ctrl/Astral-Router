import { expect, test } from "bun:test";
import { createServer } from "../server";

const tools = (local: boolean) => Object.keys((createServer({ local }) as any)._registeredTools).sort();
const READ_ONLY = ["fs_list", "lookup_ref", "read_skill", "route_task", "search_longtail"];

test("over the internet: only the five read-only skill tools", () => expect(tools(false)).toEqual(READ_ONLY));
test("on this PC: memory and bundled tools as well", () => expect(tools(true)).toEqual([...READ_ONLY,
  "call_bundled_tool", "list_bundled_tools", "memory_delete", "memory_save", "memory_search", "pack_status", "project_context"].sort()));
