// Task routing: facet-aware scoring, complementary synergy chains, conflict suppression, and subagent role delegation.
import { aas, refresh, type Skill, skills, version, words } from "./catalog";
import { CONFLICT_GROUPS, SUBAGENT_ROLES, SYNERGIES, TRIGGER_BOOSTS } from "./synergies";

const HINTS: [RegExp, string][] = [
  [/debug|\bbugs?\b|flaky|crash|failing|broken|stack ?trace/, "systematic-debugging"],
  [/\btdd\b|test[- ]driven|unit tests?/, "test-driven-development"],
  [/brainstorm|new feature|ideat/, "brainstorming"],
  [/\bplan(ning)?\b|implementation plan|write a plan|step[- ]by[- ]step plan/, "writing-plans"],
  [/research plan|research roadmap|study design/, "research-planning research-workflow"],
  [/deep research|research report|comprehensive research/, "research-deep research-report"],
  [/literature review|literature search|related work|papers?\b|citations?\b/, "literature-review literature-search"],
  [/github research|find repos|open.?source survey/, "github-research"],
  [/experiment design|hypothesis|ablation|novelty/, "experiment-design novelty-assessment"],
  [/atomic decompos|break down complex/, "atomic-decomposition"],
  [/survey generation|state of the art/, "survey-generation"],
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

const CATEGORIES: [RegExp, string][] = [
  [/\bplan(ning)?\b|\bspec\b|roadmap|brainstorm|requirements|tickets|design doc/, "planning"],
  [/research|investigat|compare|analy[sz]|survey|explore|what.?s working/, "research"],
  [/debug|\bbugs?\b|flaky|crash|failing|broken|stack ?trace|diagnos/, "debugging"],
  [/\btdd\b|test[- ]driven|unit tests?|\be2e\b|playwright|coverage/, "testing"],
  [/\bui\b|\bux\b|front.?end|dashboard|landing page|web ?site|web ?page|accessib|a11y|css/, "design"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz|oauth|owasp/, "security"],
  [/code review|review.*(diff|\bpr\b|pull request)|bloat|tech(nical)? debt|refactor/, "review"],
  [/\bship\b|deploy|release|open a pr\b|pull request/, "shipping"],
  [/architecture|system design|domain model|schema/, "architecture"],
  [/\bpc\b|on my (pc|computer|machine)|local (file|repo|workspace|folder|git)|astral[- ]?bridge|handoff|pro[- ]?context/, "pc-bridge"],
  [/\brea\b|reverse engineer|ghidra|jadx|\bapk\b|decompile|disassembl|binary analysis/, "rea"],
  [/save (this|research|memory|note)|research.{0,24}save|remember|recall|personal context|past chats?|previous (chat|session|conversation)|astral[- ]?cortex|folio|engram/, "memory"],
];

const DELEGATE_RE = /\bsubagents?\b|parallel agents?|delegate|orchestrat|multi[- ]?agent|team of agents|wave/i;

// Map each detected category to its canonical facet hint slugs so one high-scoring facet never starves another.
const FACET_ANCHORS: Record<string, string[]> = {
  planning: ["writing-plans", "brainstorming", "to-spec"],
  research: ["research-deep", "research-report", "literature-review", "research-workflow"],
  debugging: ["systematic-debugging"],
  testing: ["test-driven-development"],
  design: ["ui-ux-pro-max", "hallmark", "impeccable", "taste-skill", "accessibility-engineering"],
  security: ["security-review"],
  review: ["review", "ponytail-audit", "ponytail-debt"],
  shipping: ["gstack-ship", "verification-before-completion"],
  architecture: ["codebase-design", "improve-codebase-architecture"],
};

export function detectCategories(task: string): string[] {
  const text = task.toLowerCase();
  const out: string[] = [];
  for (const [pattern, cat] of CATEGORIES) if (pattern.test(text)) out.push(cat);
  return out;
}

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

/** The task's significant stemmed words plus detected category tags: safe to keep. */
export function taskWords(task: string) {
  refresh();
  stats();
  longtail ??= words([...aas.keys()].join(" "));
  const baseWords = [...askedWords(task.toLowerCase())]
    .filter((w) => w.length > 1 && !VERBS.has(w) && !/^\d+$/.test(w) && (df.has(w) || longtail!.has(w)))
    .slice(0, 35);
  const cats = detectCategories(task).map((c) => `cat:${c}`);
  return [...new Set([...baseWords, ...cats])].slice(0, 40);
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
    const boostWords = TRIGGER_BOOSTS[s.slug] ? words(TRIGGER_BOOSTS[s.slug]!.join(" ")) : undefined;
    for (const w of asked) {
      if (s.words.has(w)) keywords += Math.log(skills.size / df.get(w)!) * (VERBS.has(w) ? 0.3 : s.slugWords.has(w) ? 2 : 1);
      else if (boostWords?.has(w)) keywords += Math.log(skills.size / (df.get(w) ?? 1)) * 0.9;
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

function competes(a: Skill, b: Skill): boolean {
  if (base(a) === base(b)) return true;
  for (const group of CONFLICT_GROUPS) {
    if (group.includes(a.slug) && group.includes(b.slug)) return true;
  }
  // High lexical overlap between two skills' descriptions means they solve the same sub-problem.
  let shared = 0;
  for (const w of a.words) if (b.words.has(w)) shared++;
  const union = a.words.size + b.words.size - shared;
  return union > 0 && shared / union >= 0.5;
}

/** Pick all distinct, non-competing skills across all active facets + complementary synergy chains. */
function pick(task: string, options: RouteOptions) {
  const categories = detectCategories(task);
  const ranked = rank(task, options);
  const chosen: Skill[] = [];
  const rest: Skill[] = [];
  const max = options.limit ?? Number.POSITIVE_INFINITY;
  const conflicts = (s: Skill) => options.limit === undefined && chosen.some((c) => competes(c, s));
  const top = ranked.reduce((best, m) => Math.max(best, m.base), 0);
  const multiFacet = categories.filter((c) => c !== "pc-bridge" && c !== "rea").length >= 2;
  const threshold = Math.max(4, top * 0.65);

  for (const { s, score, hinted, spelled } of ranked) {
    const close = options.limit !== undefined || !chosen.length || spelled || hinted || score >= threshold;
    if (chosen.length < max && close && !conflicts(s)) chosen.push(s);
    else rest.push(s);
    if (rest.length >= 25) break;
  }

  // Facet-balanced coverage: for multi-part tasks, ensure every active facet gets its best non-competing skill.
  if (options.limit === undefined && multiFacet) {
    for (const cat of categories) {
      const anchors = FACET_ANCHORS[cat];
      if (!anchors?.length) continue;
      if (chosen.some((c) => anchors.includes(c.slug))) continue;
      const bestForFacet = ranked.find((m) => anchors.includes(m.s.slug) && m.score >= 3 && !conflicts(m.s));
      if (bestForFacet) {
        chosen.push(bestForFacet.s);
        const idx = rest.indexOf(bestForFacet.s);
        if (idx >= 0) rest.splice(idx, 1);
      }
    }
  }

  // Complementary synergy chains: when a multi-part or workflow task picks a primary skill, pair its non-competing companion
  // if that companion also has textual/category relevance (never bloating simple 1-shot lookups).
  if (options.limit === undefined && (multiFacet || DELEGATE_RE.test(task))) {
    const snapshot = [...chosen];
    for (const primary of snapshot) {
      for (const companionSlug of SYNERGIES[primary.slug] ?? []) {
        const companion = skills.get(companionSlug);
        if (!companion || chosen.includes(companion) || conflicts(companion)) continue;
        // Only pull in companions when they belong to a multi-step/delegated workflow or matched the task.
        const matched = ranked.some((m) => m.s === companion && m.score >= 2);
        if (matched || DELEGATE_RE.test(task) || companionSlug === "verification-before-completion") {
          chosen.push(companion);
          const idx = rest.indexOf(companion);
          if (idx >= 0) rest.splice(idx, 1);
        }
      }
    }
  }

  // Often-used non-competing skills for this project/category are lifted in automatically.
  const lifts = ranked.filter((m) => m.use >= OFTEN && !chosen.includes(m.s) && !conflicts(m.s)).sort((a, b) => b.use - a.use);
  for (const lift of lifts) {
    if (conflicts(lift.s)) continue;
    const last = ranked.find((m) => m.s === chosen.at(-1));
    const full = chosen.length >= max;
    if (!full || (max > 1 && last && !last.spelled && last.use < lift.use)) {
      if (full) rest.unshift(chosen.pop()!);
      chosen.push(lift.s);
      if (rest.includes(lift.s)) rest.splice(rest.indexOf(lift.s), 1);
      if (options.limit !== undefined) break;
    }
  }
  options.onPick?.(chosen);
  const twins = rest.filter((r) => chosen.some((c) => base(c) === base(r)));
  const also = [...new Set([...twins, ...rest])].slice(0, 3);
  return { chosen, also, categories };
}

/** Deterministic per-subagent skill assignments so each delegated agent loads only its own scoped skills. */
export function subagentPlan(task: string, chosen: Skill[], categories: string[]) {
  const shouldDelegate = DELEGATE_RE.test(task) || categories.filter((c) => c !== "pc-bridge" && c !== "rea").length >= 2;
  if (!shouldDelegate) return [];
  const plan: { role: string; skills: string[]; bridge?: boolean }[] = [];
  for (const spec of SUBAGENT_ROLES) {
    if (!spec.categories.some((c) => categories.includes(c))) continue;
    if (spec.bridge) {
      plan.push({ role: spec.role, skills: [], bridge: true });
      continue;
    }
    const assigned: Skill[] = [];
    // Prefer skills already chosen for this task that fit this role, without any competing duplicates.
    for (const s of chosen) {
      if (spec.preferred.includes(s.slug) && !assigned.some((a) => competes(a, s))) assigned.push(s);
    }
    // If the role is active but none of its preferred slugs were in chosen, add the top matching non-competing preferred slug.
    if (!assigned.length) {
      for (const slug of spec.preferred) {
        const s = skills.get(slug);
        if (s && !assigned.some((a) => competes(a, s))) {
          assigned.push(s);
          break;
        }
      }
    }
    if (assigned.length) plan.push({ role: spec.role, skills: assigned.map((s) => s.slug) });
  }
  return plan;
}

export function route(task: string, options: RouteOptions = {}): Skill[] {
  return pick(task, options).chosen;
}

export function routeText(task: string, options: RouteOptions = {}) {
  const { chosen, also, categories } = pick(task, options);
  const needsBridge = categories.includes("pc-bridge") || categories.includes("rea");
  const needsCortex = categories.includes("memory");
  if (!chosen.length && !needsBridge && !needsCortex) {
    return "No skill matches this task. Try search_longtail for niche topics, or browse with fs_list.";
  }
  const often = (s: Skill) => {
    const use = options.learned?.get(s.slug);
    return use?.here && use.strength >= OFTEN ? " - often used in this project" : "";
  };
  const header = `[Astral Router | categories: ${categories.join(", ") || "general"} | picks: ${chosen.map((s) => s.slug).join(", ") || "none"}${needsBridge ? " | bridge: astral-bridge" : ""}${needsCortex ? " | memory: astral-cortex" : ""}]`;
  const blocks = [header, ...chosen.map((s) => [
    `${s.slug} (${s.source}, ${s.lines} lines)${often(s)}`,
    `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
    `  SKILL_ROOT: ${s.root}`,
    `  read_skill path: ${s.slug}`,
  ].join("\n"))];
  const roles = subagentPlan(task, chosen, categories);
  if (roles.length >= 2) {
    blocks.push(
      `Subagent skill assignments (pass each subagent ONLY its role's skills):\n` +
      roles.map((r) =>
        r.bridge
          ? `  - ${r.role}: use astral-bridge via call_bundled_tool(server: "astral-bridge", ...)`
          : `  - ${r.role}: ${r.skills.join(", ")}`,
      ).join("\n"),
    );
  }
  if (needsBridge) {
    blocks.push(
      `Bridge route (astral-bridge):\n` +
      `  This task accesses your PC or REA. Use list_bundled_tools(server: "astral-bridge") and call_bundled_tool(server: "astral-bridge", tool: ..., args: ...) directly.`,
    );
  }
  if (needsCortex) {
    blocks.push(
      `Memory route (astral-cortex):\n` +
      `  Use astral-cortex via call_bundled_tool(server: "astral-cortex", tool: "cortex_save_research" | "cortex_search" | "cortex_ingest_session", args: ...) for explicit research saves (kept shelf), cross-chat recall, or session capture (saved shelf).`,
    );
  }
  if (also.length) blocks.push(`Also available: ${also.map((s) => s.slug).join(", ")}`);
  return blocks.join("\n\n");
}
