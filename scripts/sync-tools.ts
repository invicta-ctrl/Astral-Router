// Run by hand when a server is added or upgraded:
//   bun scripts/sync-tools.ts [name] [--from <defs.json>] [--registry [mcp-registry.json]]
// Starts each server once, reads tools/list and writes tool-manifest.json without clobbering offline servers.
// With --registry, reconciles mcps/manifests/mcp-registry.json against packs.json before syncing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadPacks } from "../src/packs";
import { createManager, type ServerDef } from "../src/proxy/manager";
import { MANIFEST, readManifest } from "../src/proxy/register";

const args = process.argv.slice(2);
const at = args.indexOf("--from");
const from = at < 0 ? join(import.meta.dir, "..", "packs.json") : args.splice(at, 2)[1]!;

let registryPath: string | null = null;
const regIdx = args.indexOf("--registry");
if (regIdx >= 0) {
  const next = args[regIdx + 1];
  if (next && !next.startsWith("--")) {
    registryPath = resolve(next);
    args.splice(regIdx, 2);
  } else {
    registryPath = resolve(import.meta.dir, "..", "..", "mcps", "manifests", "mcp-registry.json");
    args.splice(regIdx, 1);
  }
}

const only = args[0];

if (registryPath) {
  if (!existsSync(registryPath)) {
    throw new Error(`Registry file not found: ${registryPath}`);
  }
  const reg = JSON.parse(readFileSync(registryPath, "utf8")) as {
    servers?: Array<{ id: string; repoPath?: string; entry?: string; args?: string[]; runtime?: string; transport?: string[] }>;
  };
  const packsRaw = JSON.parse(readFileSync(from, "utf8")) as { packs?: unknown[]; servers?: Record<string, ServerDef> };
  packsRaw.servers = packsRaw.servers ?? {};
  let added = 0;
  for (const srv of reg.servers ?? []) {
    if (srv.id === "astral-router") continue; // router does not proxy itself
    if (Object.hasOwn(packsRaw.servers, srv.id)) continue;
    if (!srv.transport?.includes("stdio") || !srv.runtime || !srv.repoPath || !srv.entry) continue;
    const repoPath = srv.repoPath.replace(/\$\{ASTRAL_ROOT\}/g, "${ASTRAL_ROOT}");
    const entryPath = `${repoPath.replace(/\\/g, "/").replace(/\/+$/, "")}/${srv.entry.replace(/\\/g, "/")}`;
    packsRaw.servers[srv.id] = {
      command: srv.runtime,
      args: [entryPath, ...(srv.args ?? [])],
      description: `Registry MCP server (${srv.id})`,
    };
    added++;
    console.log(`registry reconcile: added "${srv.id}" to ${from}`);
  }
  if (added > 0) {
    writeFileSync(from, JSON.stringify(packsRaw, null, 2) + "\n", "utf8");
  } else {
    console.log(`registry reconcile: ${from} already includes all stdio servers from ${registryPath}`);
  }
}

const defs = loadPacks(from).servers;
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
