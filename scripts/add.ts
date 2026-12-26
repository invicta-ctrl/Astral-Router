// bun run add <what>: add skills, packs and child MCP servers, or check them. Never overwrites anything.
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { dirents, missing, skills, stack, warnings } from "../src/catalog";
import { forget } from "../src/learn";
import { loadPacks, PACKS_FILE, PACKS_ROOT } from "../src/packs";

const USAGE = `usage: bun run add <what>
  skill <folder>                    copy a folder holding SKILL.md into custom/
  skill --new <name>                create a starter skill in custom/
  pack <folder> [name]              add a skill stack folder that sits next to the others
  server <name> <command> [args...] add a child MCP server (packages pinned to a version)
  list                              packs, skill counts and servers
  check                             validate everything
  forget-learning                   clear what routing learned from use (not the memories)`;
const NAME = /^[a-z0-9]([a-z0-9._-]*[a-z0-9_-])?$/i;

function need(value: string | undefined, what: string) {
  if (!value) throw new Error(`Missing ${what}.\n${USAGE}`);
  return value;
}

/** packs.json as written, including entries the loader would skip. */
function read(file: string): { packs: { name: string; folder: string }[]; servers: Record<string, unknown> } {
  const data = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  return { ...data, packs: data.packs ?? [], servers: data.servers ?? {} };
}

function save(file: string, data: unknown) {
  const text = JSON.stringify(data, null, 2).replace(
    /\[\s+("(?:[^"\\\n]|\\.)*"(?:,\s+"(?:[^"\\\n]|\\.)*")*)\s+\]/g, // lists of strings stay on one line
    (_, items: string) => `[${items.replace(/",\s+"/g, '", "')}]`,
  );
  writeFileSync(file, `${text}\n`);
}

/** Why this server command may fetch something else tomorrow, or "". */
export function unpinned(command: string, args: string[]) {
  if ([command, ...args].some((a) => a.includes("@latest"))) return "@latest is refused: pin an exact version.";
  const tool = basename(command).toLowerCase().replace(/\.(cmd|exe|ps1)$/, "");
  const direct = tool === "npx" || tool === "bunx";
  if (!direct && !(["npm", "pnpm", "yarn", "bun"].includes(tool) && ["exec", "dlx", "x"].includes(args[0] ?? ""))) return "";
  const rest = direct ? args : args.slice(1);
  const flag = rest.findIndex((a) => a === "-p" || a === "--package");
  const spec = rest.find((a) => a.startsWith("--package="))?.slice(10) ??
    (flag >= 0 ? rest[flag + 1] : rest.find((a) => !a.startsWith("-"))) ?? "";
  if (/^(@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+([-+][\w.+-]+)?$/.test(spec)) return "";
  return `"${spec}" is not pinned: use <package>@<exact version>.`;
}

function newSkill(root: string, name: string) {
  if (!NAME.test(name)) throw new Error(`Bad skill name "${name}": use letters, digits, dots, dashes or underscores.`);
  const key = name.toLowerCase();
  if (key === "principles" || key === "aas" || [...skills.keys()].some((k) => k.toLowerCase() === key)) {
    throw new Error(`The name "${name}" is taken.`);
  }
  const dest = join(root, "custom", name);
  if (existsSync(dest)) throw new Error(`${dest} already exists.`);
  return dest;
}

function addSkill(root: string, args: string[]) {
  if (args[0] === "--new") {
    const name = need(args[1], "the skill name");
    const dest = newSkill(root, name);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), `---
name: ${name}
description: "Replace this: what the skill does and the words people use when they need it."
---

# ${name}

Steps the agent should follow.
`, { flag: "wx" });
    return `Created ${join(dest, "SKILL.md")}. Edit its description: routing reads it.`;
  }
  const from = resolve(need(args[0], "the skill folder"));
  if (!existsSync(join(from, "SKILL.md"))) throw new Error(`No SKILL.md in ${from}.`);
  const dest = newSkill(root, basename(from));
  cpSync(from, dest, { recursive: true, filter: (path) => !/^(\.env.*|\.git|node_modules)$/i.test(basename(path)) });
  return `Copied to ${dest}.`;
}

function addPack(file: string, root: string, args: string[]) {
  const folder = need(args[0], "the stack folder").replace(/[\\/]+$/, "");
  const dir = resolve(root, folder);
  if (dir === resolve(root) || dir !== join(root, basename(dir)) || !existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`"${folder}" is not a folder in ${root}. Put the stack there first.`);
  }
  // Dropping the version suffix lets a newer download of the same stack be picked up by itself.
  const short = basename(dir).replace(/-(v?\d+\.\d+.*|[0-9a-f]{7,40})$/i, "");
  const prefix = stack(short, root) === stack(basename(dir), root) ? short : basename(dir);
  const name = args[1] ?? short.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
  if (!NAME.test(name) || ["custom", "aas", "principles"].includes(name.toLowerCase())) throw new Error(`Bad pack name "${name}".`);
  const data = read(file);
  const clash = data.packs.find((p) => p.name.toLowerCase() === name.toLowerCase() || p.folder === prefix);
  if (clash) throw new Error(`packs.json already has pack "${clash.name}" (folder ${clash.folder}).`);
  const base = stack(basename(dir), root)!;
  const holds = (path: string) => dirents(join(base, path)).some((e) => existsSync(join(base, path, e.name, "SKILL.md")));
  const groups = dirents(join(base, "skills")).filter((e) => e.isDirectory()).map((e) => `skills/${e.name}`);
  let roots = ["skills", ".claude/skills", ...groups.filter((g) => !existsSync(join(base, g, "SKILL.md")))].filter(holds);
  if (!roots.length && holds(".")) roots = ["."];
  if (!roots.length) throw new Error(`No folders with a SKILL.md found in ${base}.`);
  data.packs.push({ name, folder: prefix, roots, preferred: [] } as { name: string; folder: string });
  save(file, data);
  return `Added pack "${name}" (folder ${prefix}, roots ${roots.join(", ")}). Its skills are ${name}/<skill>. Restart to load them.`;
}

function addServer(file: string, args: string[]) {
  const name = need(args[0], "the server name");
  const command = need(args[1], "the command");
  const rest = args.slice(2);
  if (!NAME.test(name)) throw new Error(`Bad server name "${name}".`);
  const problem = unpinned(command, rest);
  if (problem) throw new Error(problem);
  const data = read(file);
  if (Object.hasOwn(data.servers, name)) throw new Error(`packs.json already has a server "${name}".`);
  data.servers[name] = { command, args: rest };
  save(file, data);
  return `Added server "${name}". Add a "description" to it in packs.json, then restart.`;
}

function list(file: string) {
  const { packs, servers } = loadPacks(file);
  const count = (source: string) => [...skills.values()].filter((s) => s.source === source).length;
  return [
    ...packs.map((p) => `pack ${p.name}: ${count(p.name)} skills (${p.folder})`),
    `custom: ${count("custom")} skills`,
    ...Object.entries(servers).map(([n, s]) => `server ${n}: ${[s.command, ...s.args].join(" ")}`),
  ].join("\n");
}

function check(file: string, root: string) {
  const { packs, servers, errors } = loadPacks(file);
  for (const p of packs) if (!stack(p.folder, root)) errors.push(`pack ${p.name}: no folder "${p.folder}*" in ${root}`);
  for (const [name, s] of Object.entries(servers)) {
    const problem = unpinned(s.command, s.args);
    if (problem) errors.push(`server ${name}: ${problem}`);
  }
  const notes = [...warnings, ...missing.map((m) => `missing ${m}`)];
  for (const s of skills.values()) if (!s.description) notes.push(`${s.slug} has no description`);
  const report = [...errors.map((e) => `error: ${e}`), ...notes.map((n) => `warning: ${n}`)];
  if (errors.length) throw new Error(report.join("\n"));
  return [...report, `OK: ${packs.length} packs, ${skills.size} skills, ${Object.keys(servers).length} servers.`].join("\n");
}

/** file and root are parameters so that tests can work on copies. */
export function run([what, ...args]: string[], { file = PACKS_FILE, root = PACKS_ROOT } = {}) {
  if (what === "skill") return addSkill(root, args);
  if (what === "pack") return addPack(file, root, args);
  if (what === "server") return addServer(file, args);
  if (what === "list") return list(file);
  if (what === "check") return check(file, root);
  if (what === "forget-learning") return forget();
  throw new Error(USAGE);
}

if (import.meta.main) {
  try {
    console.log(run(process.argv.slice(2)));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}
