// Task routing: intent hints plus keyword scoring over the catalog. AAS and book references are not in it.
import { refresh, type Skill, skills, version, words } from "./catalog";

const HINTS: [RegExp, string][] = [
  [/debug|\bbugs?\b|flaky|crash|failing|broken|stack ?trace/, "systematic-debugging"],
  [/\btdd\b|test[- ]driven|unit tests?/, "test-driven-development"],
  [/brainstorm|new feature|ideat/, "brainstorming"],
  [/bloat|over.?engineer|dead code|unused code|simplif/, "ponytail-audit"],
  [/tech(nical)? debt/, "ponytail-debt"],
  [/code review|review.*(diff|\bpr\b|pull request)/, "review ponytail-review"],
  [/\bship\b|open a pr\b|pull request/, "gstack-ship"],
  [/deploy|release/, "land-and-deploy canary"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz/, "security-review"],
  [/\bdocx\b|word doc/, "docx"],
  [/\bpdfs?\b/, "pdf"],
  [/\bpptx\b|powerpoint|slide deck|presentation/, "pptx"],
  [/landing page|web ?site|web ?page|hero section/, "taste-skill ui-ux-pro-max"],
  [/\bui\b|\bux\b|front.?end|dashboard/, "ui-ux-pro-max"],
  [/accessib|a11y|wcag/, "accessibility-engineering"],
  [/performance|latency|\bslow\b|optimi[sz]/, "performance-optimization"],
  [/observab|logging|metrics|tracing/, "observability-and-instrumentation"],
  [/deprecat|migrat/, "deprecation-and-migration"],
  [/\bapi\b|endpoint/, "api-design"],
  [/\bmcp\b/, "mcp-builder"],
  [/architecture|refactor/, "codebase-design improve-codebase-architecture"],
  [/worktree/, "using-git-worktrees"],
  [/subagent|parallel agents/, "subagent-driven-development dispatching-parallel-agents"],
];
const PROSE = /caveman|cave[ -]?mode|terse[ -]prose/;

const HINT = 8; // about two rare keywords: a skill that matches the task's own nouns can still beat an intent hint
const PREFERRED = 1.15; // wins over a near-equal overlap
const EXTRA = 2; // a stack or boost match
// Words that say what to do and not what about (stemmed): they match hundreds of skills.
const VERBS = new Set(["mak", "creat", "writ", "add", "build", "new", "set", "up", "get", "want", "need", "help", "pleas", "some"]);
// Other names for what a skill is called.
const SAME: [RegExp, string][] = [[/\bend[ -]to[ -]end\b/g, "e2e"], [/\bexcel\b/g, "excel xlsx"]];

let seen = -1;
let df = new Map<string, number>();
let average = 1;

function stats() {
  if (seen === version) return;
  seen = version;
  df = new Map();
  let total = 0;
  for (const s of skills.values()) {
    total += s.words.size;
    for (const w of s.words) df.set(w, (df.get(w) ?? 0) + 1);
  }
  average = total / (skills.size || 1);
}

export type RouteOptions = { limit?: number; stack?: string[]; boost?: string[] };

/** Every matching skill, best first. */
function rank(task: string, { stack = [], boost = [] }: RouteOptions) {
  refresh();
  stats();
  const text = task.toLowerCase();
  const asked = words(SAME.reduce((t, [from, to]) => t.replace(from, to), text));
  const tech = words(stack.join(" "));
  const bonus = new Map<string, number>();
  for (const [pattern, slugs] of HINTS) {
    if (pattern.test(text)) slugs.split(" ").forEach((slug, i) => bonus.set(slug, (bonus.get(slug) ?? 0) + HINT - i));
  }
  const prose = PROSE.test(text);
  const matches: { s: Skill; score: number; hinted: boolean }[] = [];
  for (const s of skills.values()) {
    if (s.explicit && !prose && !text.includes(s.slug)) continue;
    let keywords = 0;
    for (const w of asked) {
      if (s.words.has(w)) keywords += Math.log(skills.size / df.get(w)!) * (VERBS.has(w) ? 0.3 : s.slugWords.has(w) ? 2 : 1);
    }
    const hint = bonus.get(s.slug) ?? 0;
    if (hint + keywords < 2) continue; // a single very common word is not a match
    // A long description matches many tasks by chance: broad skills count for less than specific ones.
    let score = hint + keywords / Math.sqrt(Math.max(0.6, s.words.size / average));
    // A task that spells out a skill's whole name ("database migrations") means that skill.
    if (s.slugWords.size > 1 && [...s.slugWords].every((w) => asked.has(w))) score += HINT;
    if (s.preferred) score *= PREFERRED;
    if ([...tech].some((w) => s.words.has(w))) score += EXTRA;
    if (boost.includes(s.source)) score += EXTRA;
    matches.push({ s, score, hinted: hint > 0 });
  }
  return matches.sort((a, b) => b.score - a.score || a.s.slug.localeCompare(b.s.slug));
}

const base = (s: Skill) => s.slug.slice(s.slug.lastIndexOf("/") + 1);

/** The best skills (one, or two when the second is hinted or close, unless a limit is given) and alternatives. */
function pick(task: string, options: RouteOptions) {
  const ranked = rank(task, options);
  const chosen: Skill[] = [];
  const rest: Skill[] = [];
  const max = options.limit ?? 2;
  const repeats = (s: Skill) => options.limit === undefined && chosen.some((c) => base(c) === base(s));
  for (const { s, score, hinted } of ranked) {
    const close = options.limit !== undefined || !chosen.length || hinted || score >= ranked[0]!.score * 0.75;
    // Unless more were asked for, the same name from another pack is an alternative, not a second pick.
    if (chosen.length < max && close && !repeats(s)) chosen.push(s);
    else rest.push(s);
    if (rest.length >= 20) break;
  }
  const twins = rest.filter((r) => chosen.some((c) => base(c) === base(r)));
  const also = [...new Set([...twins, ...rest])].slice(0, 3);
  return { chosen, also };
}

export function route(task: string, options: RouteOptions = {}): Skill[] {
  return pick(task, options).chosen;
}

export function routeText(task: string, options: RouteOptions = {}) {
  const { chosen, also } = pick(task, options);
  if (!chosen.length) return "No skill matches this task. Try search_longtail for niche topics, or browse with fs_list.";
  const blocks = chosen.map((s) => [
    `${s.slug} (${s.source}, ${s.lines} lines)`,
    `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
    `  SKILL_ROOT: ${s.root}`,
    `  read_skill path: ${s.slug}`,
  ].join("\n"));
  if (also.length) blocks.push(`Also available: ${also.map((s) => s.slug).join(", ")}`);
  return blocks.join("\n\n");
}
