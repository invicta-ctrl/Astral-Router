import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { childEnv, createManager, type Manager, type ServerDef } from "./manager";
import { registerProxy } from "./register";

const dir = mkdtempSync(join(tmpdir(), "proxy-test-"));
const __prevCortex = { home: process.env.ASTRAL_CORTEX_HOME, skip: process.env.ASTRAL_CORTEX_SKIP_INGEST };
process.env.ASTRAL_CORTEX_HOME = join(dir, "cortex-home");
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
const log = join(dir, "starts.log");
const FIXTURE = join(import.meta.dir, "fixture-server.ts");
const def = (extra: Partial<ServerDef> = {}): ServerDef =>
  ({ command: process.execPath, args: [FIXTURE], description: "test server", env: { FIXTURE_LOG: log }, ...extra });
const starts = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0);

const managers: Manager[] = [];
function manager(defs: Record<string, ServerDef> = { fx: def() }) {
  const m = createManager(defs);
  managers.push(m);
  return m;
}
afterAll(async () => {
  await Promise.all(managers.map((m) => m.stopAll()));
  if (__prevCortex.home === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = __prevCortex.home;
  if (__prevCortex.skip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = __prevCortex.skip;
  rmSync(dir, { recursive: true, force: true });
});

async function call(m: ReturnType<typeof createManager>, name: string, value?: string) {
  const result = await m.use("fx", (client, options) => client.callTool({ name, arguments: { value } }, options));
  return (result.content[0] as { text: string }).text;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function gone(...pids: number[]) {
  for (let i = 0; i < 100 && pids.some(alive); i++) await Bun.sleep(50);
  return pids.filter(alive);
}

test("starts on the first call only, and parallel calls share one instance", async () => {
  const before = starts();
  const m = manager();
  expect(starts()).toBe(before);
  expect(m.status()[0]!.running).toBe(false);
  const answers = await Promise.all(["a", "b", "c", "d"].map((v) => call(m, "echo", v)));
  expect(new Set(answers.map((a) => a.split(" ")[0])).size).toBe(1);
  expect(starts()).toBe(before + 1);
  await m.stopAll();
});

test("stops when idle, but never during a call", async () => {
  const m = manager({ fx: def({ idleMinutes: 0.005 }) }); // 300 ms
  const pid = Number(await call(m, "slow", "900"));
  expect(m.status()[0]!.running).toBe(true);
  expect(await gone(pid)).toEqual([]);
  expect(m.status()[0]!.running).toBe(false);
});

test("idleTtlMs reaps idle child cleanly and exposes lastUsedAt, reapIdle, and closeAll", async () => {
  const m = createManager({ fx: def() }, { idleTtlMs: 100, reapIntervalMs: 50 });
  managers.push(m);
  const pid = Number((await call(m, "echo", "ttl")).split(" ")[0]);
  expect(pid).toBeGreaterThan(0);
  const st = m.status()[0]!;
  expect(st.running).toBe(true);
  expect(typeof st.lastUsedAt).toBe("number");
  expect(await gone(pid)).toEqual([]);
  expect(m.status()[0]!.running).toBe(false);

  // Manual reapIdle() test with longer TTL
  const m2 = createManager({ fx: def({ idleTtlMs: 60_000 }) });
  managers.push(m2);
  const pid2 = Number((await call(m2, "echo", "manual")).split(" ")[0]);
  expect(pid2).toBeGreaterThan(0);
  expect(await m2.reapIdle(Date.now())).toBe(0);
  expect(await m2.reapIdle(Date.now() + 60_001)).toBe(1);
  expect(await gone(pid2)).toEqual([]);
  await m2.closeAll();
});

test("a crashed server is restarted by the next call", async () => {
  const m = manager();
  const first = (await call(m, "echo", "x")).split(" ")[0];
  // awaited directly: bun 1.4.4 does not deliver child process events while expect().rejects waits
  expect(await call(m, "crash").catch((e: Error) => e.message)).toStartWith("fx:");
  expect(m.status()[0]!.lastError).toContain("fx:");
  expect((await call(m, "echo", "x")).split(" ")[0]).not.toBe(first);
  await m.stopAll();
});

test("a server that cannot start reports its stderr, with env values hidden", async () => {
  const m = manager({
    fx: { command: process.execPath, args: ["-e", "console.error('boom ' + process.env.WHERE); process.exit(1)"], description: "", env: { WHERE: "private-value" } },
  });
  const error = await call(m, "echo").catch((e: Error) => e.message);
  expect(error).toContain("failed to start");
  expect(error).toContain("boom ***");
  expect(m.status()[0]!.running).toBe(false);
});

test("stopping during a start ends the whole tree and records no error", async () => {
  // never answers initialize, and leaves a detached grandchild like a browser
  const pids = join(dir, "mute.pids");
  const mute = join(dir, "mute.ts");
  writeFileSync(mute, `
    const grandchild = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"], detached: true });
    grandchild.unref();
    await Bun.write(process.env.PIDS, process.pid + " " + grandchild.pid);
    setInterval(() => {}, 1000);
  `);
  const m = manager({ fx: def({ args: [mute], env: { PIDS: pids } }) });
  const outcome = () => call(m, "echo").catch((e: Error) => e.message);

  const immediate = outcome(); // stopped in the same tick as the start
  const pid = m.status()[0]!.pid;
  await m.stopAll();
  expect(await immediate).toBe("fx: stopped while starting");
  if (pid) expect(await gone(pid)).toEqual([]);

  rmSync(pids, { force: true });
  const later = outcome(); // stopped while initialize is unanswered
  for (let i = 0; i < 100 && !(existsSync(pids) && readFileSync(pids, "utf8")); i++) await Bun.sleep(30);
  const tree = readFileSync(pids, "utf8").split(" ").map(Number);
  expect(tree.map(alive)).toEqual([true, true]);
  await m.stopAll();
  expect(await later).toBe("fx: stopped while starting");
  expect(await gone(...(process.platform === "win32" ? tree : [tree[0]!]))).toEqual([]);
  expect(m.status()[0]).toMatchObject({ running: false, lastError: undefined });
}, 20_000);

test("batch files are refused", async () => {
  const m = manager({ fx: def({ command: "C:/nowhere/tool.cmd" }) });
  expect(await call(m, "echo").catch((e: Error) => e.message)).toContain("batch files");
});

test("children get a minimal environment without secrets", async () => {
  const planted = { ASTRAL_ROUTER_TOKEN: "t".repeat(40), GITHUB_TOKEN: "g", MY_API_KEY: "k", UNRELATED_SETTING: "u" };
  Object.assign(process.env, planted);
  try {
    const m = manager({ fx: def({ env: { OWN: "1", ASTRAL_ROUTER_WEBHOOK_SECRET: "s" } }) });
    const seen = (JSON.parse(await call(m, "env")) as string[]).map((n) => n.toUpperCase());
    expect(seen).toContain("PATH");
    expect(seen).toContain("OWN");
    for (const name of [...Object.keys(planted), "ASTRAL_ROUTER_WEBHOOK_SECRET"]) expect(seen).not.toContain(name);
    expect(Object.keys(childEnv()).filter((n) => /token|secret|key|astral_router/i.test(n))).toEqual([]);
    await m.stopAll();
  } finally {
    for (const name of Object.keys(planted)) delete process.env[name];
  }
});

test.skipIf(process.platform !== "win32")("stopping ends the whole process tree, even after the direct child was killed", async () => {
  const m = manager();
  const [child, grandchild] = (await call(m, "spawn")).split(" ").map(Number) as [number, number];
  expect(alive(grandchild)).toBe(true);
  await m.stopAll();
  expect(await gone(child, grandchild)).toEqual([]);

  const [second, orphan] = (await call(m, "spawn")).split(" ").map(Number) as [number, number];
  process.kill(second, "SIGKILL"); // the server started just above
  expect(await gone(second, orphan)).toEqual([]);
  await m.stopAll();
});

for (const [how, end] of [
  ["its stdin closes", (host: { stdin: { end(): void } }) => host.stdin.end()],
  ["it is killed", (host: { kill(signal: string): void }) => host.kill("SIGKILL")],
] as const) {
  test.skipIf(process.platform !== "win32")(`the whole tree ends when the router process ends: ${how}`, async () => {
    const host = Bun.spawn([process.execPath, FIXTURE, "host"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    let out = "";
    for await (const chunk of host.stdout) {
      out += new TextDecoder().decode(chunk);
      if (out.includes("\n")) break;
    }
    const pids = out.trim().split(" ").map(Number);
    expect(pids.map(alive)).toEqual([true, true]);
    end(host as never);
    expect(await gone(host.pid, ...pids)).toEqual([]);
  });
}

test("tools: manifest only, unknown tools refused without a start, results passed through", async () => {
  const manifest = join(dir, "manifest.json");
  const tools = ["echo", "image", "fail"].map((name) =>
    ({ name, description: `Fixture tool ${name}.`, inputSchema: { type: "object" } }));
  writeFileSync(manifest, JSON.stringify({ fx: { server: "fixture", version: "9.9.9", tools } }));
  const server = new McpServer({ name: "router", version: "1" });
  const proxy = registerProxy(server, { fx: def(), unsynced: def() }, manifest);
  managers.push(proxy);
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(near);
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { text: (r.content[0] as { text?: string }).text ?? "", content: r.content, isError: !!r.isError };
  };

  const listed = (await client.listTools()).tools;
  expect(listed.map((t) => t.name)).toEqual(["list_bundled_tools", "call_bundled_tool", "pack_status"]);
  expect(listed.map((t) => t.annotations?.readOnlyHint)).toEqual([true, false, true]);
  expect(listed[1]!.annotations).toMatchObject({ destructiveHint: true, openWorldHint: true });

  const before = starts();
  const all = (await ask("list_bundled_tools")).text;
  expect(all).toContain("echo, image, fail");
  expect(all).toContain("not synced");
  expect((await ask("list_bundled_tools", { query: "IMAGE" })).text).toBe("fx/image — Fixture tool image.");
  expect((await ask("list_bundled_tools", { server: "fx", query: "echo" })).text).toContain('"inputSchema"');
  for (const [srv, tool] of [["fx", "nope"], ["unsynced", "echo"], ["constructor", "echo"]]) {
    expect((await ask("call_bundled_tool", { server: srv, tool })).isError).toBe(true);
  }
  expect((await ask("pack_status")).text).toBe("fx: stopped\nunsynced: stopped");
  expect(starts()).toBe(before);

  expect((await ask("call_bundled_tool", { server: "fx", tool: "echo", args: { value: "hi" } })).text).toEndWith(" hi");
  expect((await ask("call_bundled_tool", { server: "fx", tool: "image" })).content)
    .toEqual([{ type: "image", data: "aGk=", mimeType: "image/png" }]);
  expect(await ask("call_bundled_tool", { server: "fx", tool: "fail" })).toMatchObject({ text: "it broke", isError: true });
  const status = (await ask("pack_status")).text;
  expect(status).toContain("fx: running, pid ");
  expect(status).not.toContain(log);
  await client.close();
});
