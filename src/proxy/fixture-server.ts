// Tiny MCP server for proxy.test.ts. With "host" it instead plays the router: it starts itself
// through the manager, prints the child and grandchild pids, and waits for its stdin to close.
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import { createManager } from "./manager";

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: String(value) }] });

function fixture() {
  const server = new McpServer({ name: "fixture", version: "9.9.9" });
  const tool = (name: string, run: (args: { value?: string }) => any) =>
    server.registerTool(name, {
      description: `Fixture tool ${name}.\nSecond line.`,
      inputSchema: z.object({ value: z.string().optional() }),
    }, run);
  tool("echo", ({ value }) => text(`${process.pid} ${value}`));
  tool("slow", async ({ value }) => {
    await Bun.sleep(Number(value));
    return text(process.pid);
  });
  tool("env", () => text(JSON.stringify(Object.keys(process.env))));
  // detached and silent, like a browser: outlives a parent that is killed alone
  tool("spawn", () => {
    const grandchild = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "ignore", "ignore"], detached: true,
    });
    grandchild.unref();
    return text(`${process.pid} ${grandchild.pid}`);
  });
  tool("crash", () => process.exit(1));
  tool("image", () => ({ content: [{ type: "image" as const, data: "aGk=", mimeType: "image/png" }] }));
  tool("fail", () => ({ ...text("it broke"), isError: true }));
  return server;
}

if (process.argv[2] === "host") {
  const manager = createManager({ fx: { command: process.execPath, args: [import.meta.path], description: "" } });
  process.stdin.resume();
  const result = await manager.use("fx", (client) => client.callTool({ name: "spawn", arguments: {} }));
  console.log((result.content[0] as { text: string }).text);
} else {
  if (process.env.FIXTURE_LOG) appendFileSync(process.env.FIXTURE_LOG, `${process.pid}\n`);
  serveStdio(fixture);
}
