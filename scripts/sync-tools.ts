// Run by hand when a server is added or upgraded: bun scripts/sync-tools.ts [name] [--from <defs.json>]
// Starts each server once, reads tools/list and writes tool-manifest.json. Definitions: packs.json "servers".
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createManager, type ServerDef } from "../src/proxy/manager";
import { MANIFEST, readManifest } from "../src/proxy/register";

const args = process.argv.slice(2);
const at = args.indexOf("--from");
const from = at < 0 ? join(import.meta.dir, "..", "packs.json") : args.splice(at, 2)[1]!;
const only = args[0];

const defs = (JSON.parse(readFileSync(from, "utf8")) as { servers?: Record<string, ServerDef> }).servers ?? {};
if (only && !Object.hasOwn(defs, only)) throw new Error(`No server "${only}" in ${from}`);
if (!Object.keys(defs).length) throw new Error(`No "servers" in ${from}`);

const manager = createManager(defs);
const manifest = readManifest();
if (!only) for (const name of Object.keys(manifest)) if (!Object.hasOwn(defs, name)) delete manifest[name];
let failed = 0;

for (const name of only ? [only] : Object.keys(defs)) {
  try {
    manifest[name] = await manager.use(name, async (client, options) => {
      const { tools } = await client.listTools(undefined, options);
      const info = client.getServerVersion();
      return {
        server: info?.name ?? name,
        version: info?.version ?? "",
        tools: tools.map((t) => ({
          name: t.name,
          description: (t.description ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
          inputSchema: t.inputSchema,
          annotations: t.annotations,
        })),
      };
    });
    console.log(`${name}: ${manifest[name]!.tools.length} tools (${manifest[name]!.server} ${manifest[name]!.version})`);
  } catch (error) {
    failed++;
    console.log(`${(error as Error).message}\n${name}: ${manifest[name] ? "kept the previous entry" : "no entry written"}`);
  }
  await manager.stopAll();
}

writeFileSync(MANIFEST, JSON.stringify(manifest, null, 1) + "\n");
process.exit(failed ? 1 : 0);
