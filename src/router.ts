// Task routing: intent hints plus keyword scoring over the catalog. AAS and book references are not in it.
import { aas, refresh, type Skill, skills, version, words } from "./catalog";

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

// Learning from use (src/learn.ts gives the strengths, -1 to 1).
const BONUS = 0.3; // of the best textual score, at full strength: enough to reorder close candidates
const FLOOR = 4; // what the best textual score is taken to be when the text matches little
const OFTEN = 0.6; // from this strength a skill earns the last slot, with or without a textual match
const IGNORED = 0.1; // the most that offers nobody took up can cost

export type Learned = { strength: number; here?: boolean };
export type RouteOptions = {
  limit?: number; stack?: string[]; boost?: string[];
  learned?: Map<string, Learned>; onPick?: (chosen: Skill[]) => void;
};
type Match = { s: Skill; score: number; base: number; use: number; spelled: boolean; hinted: boolean };

const askedWords = (text: string) => words(SAME.reduce((t, [from, to]) => t.replace(from, to), text));

/** How much a word says about a task: the rarer among the skills, the more. */
export function weight(word: string) {
  stats();
  return Math.log(skills.size / (df.get(word) ?? 1));
}

let longtail: Set<string> | undefined; // words in the long tail's skill names: topics no routed skill may cover

/** The task's significant stemmed words, only ones the skill catalog already uses: safe to keep. */
export function taskWords(task: string) {
  refresh();
  stats();
  longtail ??= words([...aas.keys()].join(" "));
  return [...askedWords(task.toLowerCase())]
    .filter((w) => w.length > 1 && !VERBS.has(w) && !/^\d+$/.test(w) && (df.has(w) || longtail!.has(w)))
    .slice(0, 40);
}

function learn(matches: Match[]) {
  const best = matches.reduce((top, m) => Math.max(top, m.base), FLOOR);
  for (const m of matches) {
    if (m.use > 0) m.score += m.use * BONUS * best;
    else if (!m.spelled) m.score *= 1 + m.use * IGNORED;
  }
  // Learning never moves a skill past one whose full name the task spells out.
  for (const named of matches.filter((m) => m.spelled)) {
    for (const m of matches) {
      if (!m.spelled && m.score > m.base && m.base <= named.base && m.score >= named.base) m.score = named.base - 1e-9;
    }
  }
}

/** Every matching skill, best first. */
function rank(task: string, { stack = [], boost = [], learned }: RouteOptions) {
  refresh();
  stats();
  const text = task.toLowerCase();
  const asked = askedWords(text);
  const tech = words(stack.join(" "));
  const bonus = new Map<string, number>();
  for (const [pattern, slugs] of HINTS) {
    if (pattern.test(text)) slugs.split(" ").forEach((slug, i) => bonus.set(slug, (bonus.get(slug) ?? 0) + HINT - i));
  }
  const prose = PROSE.test(text);
  const matches: Match[] = [];
  for (const s of skills.values()) {
    if (s.explicit && !prose && !text.includes(s.slug)) continue;
    let keywords = 0;
    for (const w of asked) {
      if (s.words.has(w)) keywords += Math.log(skills.size / df.get(w)!) * (VERBS.has(w) ? 0.3 : s.slugWords.has(w) ? 2 : 1);
    }
    const hint = bonus.get(s.slug) ?? 0;
    const use = s.explicit ? 0 : learned?.get(s.slug)?.strength ?? 0; // explicit-only skills are never learned in
    const spelled = s.slugWords.size > 0 && [...s.slugWords].every((w) => asked.has(w));
    if (hint + keywords < 2) { // a single very common word is not a match
      if (use >= OFTEN) matches.push({ s, score: 0, base: 0, use, spelled, hinted: false });
      continue;
    }
    // A long description matches many tasks by chance: broad skills count for less than specific ones.
    let score = hint + keywords / Math.sqrt(Math.max(0.6, s.words.size / average));
    // A task that spells out a skill's whole name ("database migrations") means that skill.
    if (s.slugWords.size > 1 && spelled) score += HINT;
    if (s.preferred) score *= PREFERRED;
    if ([...tech].some((w) => s.words.has(w))) score += EXTRA;
    if (boost.includes(s.source)) score += EXTRA;
    matches.push({ s, score, base: score, use, spelled, hinted: hint > 0 });
  }
  if (learned?.size) learn(matches);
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
  const top = ranked.reduce((best, m) => Math.max(best, m.base), 0);
  for (const { s, score, hinted } of ranked) {
    const close = options.limit !== undefined || !chosen.length || hinted || score >= top * 0.75;
    // Unless more were asked for, the same name from another pack is an alternative, not a second pick.
    if (chosen.length < max && close && !repeats(s)) chosen.push(s);
    else rest.push(s);
    if (rest.length >= 20) break;
  }
  // An often-used skill that did not make it takes the last slot, unless that one is spelled out or used as much.
  const lift = ranked.filter((m) => m.use >= OFTEN && !chosen.includes(m.s) && !repeats(m.s)).sort((a, b) => b.use - a.use)[0];
  if (lift) {
    const last = ranked.find((m) => m.s === chosen.at(-1));
    const full = chosen.length >= max;
    if (!full || (max > 1 && last && !last.spelled && last.use < lift.use)) {
      if (full) rest.unshift(chosen.pop()!);
      chosen.push(lift.s);
      if (rest.includes(lift.s)) rest.splice(rest.indexOf(lift.s), 1);
    }
  }
  options.onPick?.(chosen);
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
  const often = (s: Skill) => {
    const use = options.learned?.get(s.slug);
    return use?.here && use.strength >= OFTEN ? " - often used in this project" : "";
  };
  const blocks = chosen.map((s) => [
    `${s.slug} (${s.source}, ${s.lines} lines)${often(s)}`,
    `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
    `  SKILL_ROOT: ${s.root}`,
    `  read_skill path: ${s.slug}`,
  ].join("\n"));
  if (also.length) blocks.push(`Also available: ${also.map((s) => s.slug).join(", ")}`);
  return blocks.join("\n\n");
}
