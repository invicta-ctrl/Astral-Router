// Editor hooks: session-start, context <cwd>, route. A hook must never fail, so every path exits 0.
// Modules are imported lazily so that a broken one is caught here too.
export {};

/** The hook's JSON from stdin; {} when there is none or it is not an object. */
async function hookInput(): Promise<{ cwd?: unknown; prompt?: unknown }> {
  if (process.stdin.isTTY) return {};
  try {
    const text = await Promise.race([Bun.stdin.text(), Bun.sleep(2000).then(() => "")]);
    return JSON.parse(text.replace(/^\uFEFF/, "")) ?? {};
  } catch {
    return {};
  }
}

async function route(prompt: string, cwd: string) {
  const text = prompt.trim();
  // short replies ("yes do it") and slash commands need no routing
  if (text.length < 12 || text.split(/\s+/).length < 3 || text.startsWith("/")) return "";
  // reports from subagents and background tasks arrive as prompts too, but nobody typed them
  if (/<(task-notification|agent-message|cross-session-message|ci-monitor-event|side-sessions-event)\b|\[SYSTEM NOTIFICATION/.test(text)) return "";
  const { registerProject } = await import("./memory/projects");
  const { countRelevant } = await import("./memory/store");
  const { queryCortexReadOnly } = await import("./memory/cortex-readonly");
  let project: ReturnType<typeof registerProject>;
  try {
    project = registerProject(cwd);
  } catch (error) {
    console.error(`astral: ${(error as Error).message}`); // skills and global notes still apply
  }
  const cortex = queryCortexReadOnly(text, project?.slug);
  // Fail-closed: if Cortex reading_off === true, return 0 notes without falling back to legacy store.
  const count = cortex.blocked ? 0 : (cortex.available && cortex.count > 0 ? cortex.count : countRelevant(text, project?.slug));
  let slugs: string[] = [];
  // a bare name says too little to be opened: a few words of what the skill is for go with it
  const gist = (about: string) => (about.length > 70 ? about.slice(0, 70).replace(/\s+\S*$/, "") + "..." : about).replace(/[;()]/g, ",");
  try {
    const router = "./router"; // optional: not a literal, so type checking does not depend on it
    const { route: find, SUGGEST } = await import(router);
    const { learnedRoute } = await import("./learn");
    const options = { ...SUGGEST, stack: project?.stack, boost: project?.preferredPacks };
    const found = learnedRoute(text, options, project, "hook", (o) => find(text, o));
    slugs = found.slice(0, SUGGEST.limit).map((s: { slug: string; description: string }) => `${s.slug} (${gist(s.description)})`);
  } catch {
    // no router, no suggestion
  }
  const parts = [
    slugs.length && `MANDATORY skills that fit: ${slugs.join(", ")} — call route_task BEFORE acting`,
    count && `${count > 20 ? "20+" : count} relevant stored note${count === 1 ? "" : "s"} (memory_search)`,
  ].filter(Boolean);
  return parts.length ? `Astral Router: ${parts.join("; ")}.`.slice(0, 300) : "";
}

async function run() {
  const [command, argument] = process.argv.slice(2);
  (await import("./memory/db")).setBusyMs(500);
  if (command === "context") {
    const { context } = await import("./memory/store");
    return context(argument || process.cwd());
  }
  if (command !== "session-start" && command !== "route") {
    console.error("usage: cli.ts session-start | context <cwd> | route");
    return "";
  }
  const input = await hookInput();
  const cwd = typeof input.cwd === "string" && input.cwd ? input.cwd : process.cwd();
  if (command === "route") return typeof input.prompt === "string" ? route(input.prompt, cwd) : "";
  const { registerProject } = await import("./memory/projects");
  const { cortexSessionContextReadOnly } = await import("./memory/cortex-readonly");
  const { readHandoffSummary } = await import("./memory/handoff-readonly");
  const { countBusUnread } = await import("./bus");
  let slug: string | undefined;
  try { slug = registerProject(cwd)?.slug; } catch { /* ignore */ }
  const cortexCtx = cortexSessionContextReadOnly(slug);
  if (cortexCtx.blocked) return "";
  const handoff = slug ? readHandoffSummary(slug) : null;
  const unread = countBusUnread(slug);
  const busLine = unread > 0 ? `Astral Bus: bus_unread=${unread} (call agent_inbox)`.slice(0, 80) : null;
  if (cortexCtx.available && cortexCtx.summary) return [handoff, busLine, cortexCtx.summary].filter(Boolean).join("\n");
  const { context } = await import("./memory/store");
  return [handoff, busLine, context(cwd)].filter(Boolean).join("\n");
}

let output = "";
try {
  output = await run();
} catch (error) {
  console.error(`astral: ${error instanceof Error ? error.message : error}`);
}
// exit explicitly: an unfinished stdin read or an imported module must not keep the hook waiting
process.stdout.write(output ? output + "\n" : "", () => process.exit(0));
