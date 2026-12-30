// Task routing: facet-aware scoring, complementary synergy chains, conflict suppression, and subagent role delegation.
import { aas, readSkill, refresh, searchLongtail, type Skill, skills, version, words } from "./catalog";
import { loadPacks, type ServerConfig } from "./packs";
import { readManifest, type Manifest } from "./proxy/register";
import { CONFLICT_GROUPS, SUBAGENT_ROLES, SYNERGIES, TRIGGER_BOOSTS } from "./synergies";
import { readToolFriction } from "./learn";

// What people ask for, in their own words, and the skills for it, best first. A hint is for what no description says
// ("it does nothing when I press it"): what a skill's own name and description cover needs none.
const HINTS: [RegExp, string][] = [
  [/debug|\bbugs?\b|flaky|crash|\bfail(s|ed|ing|ure)?\b|\bbroken\b|stack ?trace|freez|\bhangs?\b|glitch|flicker|(do|does|did|is|are)(n.?t| not) (work|load|open|show|sav|respond|sync)|not working|stopped working|does nothing|(find|figure) out (why|what)|(what|what.?s|what is) causing|\bfix (it|this|the (bug|error|problem|issue))\b/, "systematic-debugging"],
  [/\btdd\b|test[- ]driven|unit tests?|tests? first/, "test-driven-development"],
  [/brainstorm|new feature|ideat|think (it|this|that) through|(have|got) an? idea|before (we|i|you) (write|build|code|start)/, "brainstorming"],
  [/(hard|tough|difficult) questions|poke holes|challenge (my|this|the)|\bgrill\b/, "grill-me"],
  [/\bplan(ning)?\b|implementation plan|step[- ]by[- ]step|break .{0,40}\b(down|into)\b|(small|smaller) (steps|pieces|parts)/, "writing-plans"],
  [/\b(a|the) (spec|prd)\b|write (up )?(the )?requirements/, "to-spec"],
  [/\btickets\b/, "to-tickets"],
  [/research plan|research roadmap|study design/, "research-planning research-workflow"],
  [/deep research|research report|comprehensive research|\bcompare\b|pros and cons/, "research-deep research-report"],
  [/literature|related work|\b(papers|studies|journals?)\b|\bcitations?\b|published/, "literature-review literature-search"],
  [/bibliograph|\breferences\b.{0,30}(format|check|fix|style)|(format|check|fix|cite).{0,30}\breferences\b/, "agent-research/citation-management"],
  [/github research|find repos|open.?source (survey|projects?|alternatives?)|existing (librar|project|tool)/, "github-research"],
  [/experiment design|design .{0,20}experiment|hypothesis|ablation/, "experiment-design"],
  [/novelty|new enough|already (done|did|been done)/, "novelty-assessment"],
  [/atomic decompos|break down complex/, "atomic-decomposition"],
  [/survey generation|state of the art/, "survey-generation"],
  [/competitors?\b|market research|what (they|others) charge/, "ecc/market-research ecc/competitive-platform-analysis"],
  [/bloat|over.?engineer|dead code|unused|nobody uses|no longer used|simplif|clean ?up (the|this|our|my) code/, "ponytail-audit addyosmani/code-simplification"],
  [/tech(nical)? debt/, "ponytail-debt"],
  [/code review|review.*(diff|\bpr\b|pull request|changes|code)|(check|look over|look at) (my|the|these) (changes|diff|code)/, "review ponytail-review"],
  [/(could|would|might|may|will) .{0,40}\b(break|affect)\b|side effects?\b/, "blast-radius change-impact"],
  [/\bprove\b|are you sure|really works?\b|double.?check|before (saying|claiming)/, "verification-before-completion"],
  [/\bship\b|open a pr\b|(open|make|create|send) (a|the) pull request/, "gstack-ship"],
  [/\bdeploy|\brelease (it|this|the)\b|(put|push|go|going|make) .{0,30}\blive\b/, "land-and-deploy"],
  [/\bcanary\b|after (the )?(deploy|release)|(watch|monitor) .{0,30}(deploy|production|live)/, "canary"],
  [/\bci\b|ci\/cd|github actions|whenever (we|i) push|on every push|automatic(ally)? .{0,20}(tests?|deploys?|builds?)/, "addyosmani/ci-cd-and-automation"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz|passwords?\b|\bleak(s|ed|ing)?\b|\bapi keys?\b|\bhack/, "security-review"],
  [/\bdocx\b|word doc/, "docx"],
  [/\bpdfs?\b/, "pdf"],
  [/\bpptx\b|power ?point|slide ?(deck|show)|\bslides\b|presentation/, "pptx"],
  [/spread ?sheet|\bexcel\b|\bxlsx\b|\bcsv\b/, "anthropics/xlsx"],
  [/landing page|web ?site|web ?page|home ?page|hero section/, "taste-skill ui-ux-pro-max"],
  [/\bui\b|\bux\b|front.?end|dashboard|(home|settings|login|app) screen|\binterface\b|(make|want|have|need) .{0,60}\blook (like|more|less|better|good|nice|modern|premium|clean|professional)|redesign/, "ui-ux-pro-max"],
  [/\bpolish\b|\bspacing\b|typography/, "impeccable"],
  [/colou?r (palette|scheme)|\bfonts\b|dark (mode|theme)/, "ui-ux-pro-max design-system"],
  [/\banimat|transitions?\b/, "gstack/design-motion"],
  [/\bbanners?\b/, "ui-ux-pro-max/banner-design"],
  [/\bposters?\b|\bflyers?\b/, "anthropics/canvas-design"],
  [/(sound|read)s? (human|natural|like (an? )?(ai|robot))|(rewrite|improve|write) .{0,20}(copy|wording|text)\b/, "taste-copywriting pstack/unslop"],
  [/accessib|a11y|wcag|screen readers?|colou?r contrast/, "accessibility-engineering"],
  [/performance|latency|\bslow(er|ly)?\b|optimi[sz]|\bfaster\b|loading time|\blag(s|gy)?\b/, "performance-optimization"],
  [/observab|logging|metrics|tracing|\blog what\b|error tracking/, "observability-and-instrumentation"],
  [/deprecat|migrat|(remove|drop|retire) the old/, "deprecation-and-migration"],
  [/database migrat|(add|drop|rename|remove) (a|the) (column|table)|schema change/, "ecc/database-migrations"],
  [/\b(rest|graphql|public) api\b|endpoint|(design|build|create|add|write) .{0,20}\bapi\b(?! key)/, "api-design"],
  [/(build|creat|writ|mak|add|develop|design|new|own) ?.{0,30}\bmcp\b|\bmcp\b.{0,20} from scratch|give (claude|the ai|an ai|the agent) .{0,20}\btools?\b/, "mcp-builder"],
  [/(anthropic|claude) (api|sdk)|prompt caching/, "claude-api"],
  [/(into|write|create|make|build|new) (a |an )?(agent |reusable |claude )?skill\b/, "skill-creator"],
  [/architecture|refactor|(restructure|structure) (it|the code|our code|this)/, "codebase-design improve-codebase-architecture"],
  [/why we (chose|picked|use|went)|decision record/, "addyosmani/documentation-and-adrs"],
  [/worktree|(two|both|several) branches/, "using-git-worktrees"],
  [/\b(orchestrat\w*|subagents?|parallel agents?|agents? in parallel|(several|multiple) agents|multi[- ]?agent)\b|\bwriter\b.{0,40}\bauditor\b|\bauditor\b.{0,40}\bwriter\b/, "dispatching-parallel-agents subagent-driven-development"],
  [/\b(tauri|three\.?js|webgl|cloudflare|durable objects?)\b/, "codebase-design"],
  [/click through|(in|with|using) (a|the|my) (real )?browser|screenshots?\b/, "browse"],
  [/\bhand.?off\b|(next|new) (session|chat) can/, "handoff"],
  [/diagrams?\b|flow ?chart/, "gstack/diagram"],
  [/\bplot (the|a|my|these)\b|(clean|paper|publication) figure/, "agent-research/figure-generation"],
  [/teach me|explain how|(like|as if) i.?m (a |an )?(beginner|new|five|child)/, "teach"],
  [/commit message/, "caveman-commit addyosmani/git-workflow-and-versioning"],
];
const PROSE = /caveman|cave[ -]?mode|terse[ -]prose/;

const CATEGORIES: [RegExp, string][] = [
  [/\bplan(ning)?\b|\bspec\b|roadmap|brainstorm|requirements|tickets|design doc/, "planning"],
  [/research|investigat|compare|analy[sz]|survey|explore|what.?s working/, "research"],
  [/debug|\bbugs?\b|flaky|crash|failing|broken|stack ?trace|diagnos|\bfix(es|ed|ing)?\b|\berrors?\b|timeout|outage|\b530\b|watchdog|troubleshoot|incident|(?:error|crash|incident|failure|fail|outage|fault|disaster|rollback)\s+recover|\brecover(?:s|ed|ing)?\s+(?:from|after)\b/, "debugging"],
  [/\btdd\b|test[- ]driven|unit tests?|\btests?\b|\be2e\b|playwright|pytest|vitest|coverage|verif(y|ication)|regression/, "testing"],
  [/\bui\b|\bux\b|front.?end|dashboard|landing page|web ?site|web ?page|accessib|a11y|css|three\.?js|\bwebgl\b/, "design"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz|oauth|owasp|harden(ing)?|\bleak(s|ed|ing)?\b|\bpii\b|credential|token|redac|sanitize/, "security"],
  [/code review|review.*(diff|\bpr\b|pull request|changes|code)|\bdiffs?\b|inspect.*(diff|changes|code|file)|bloat|tech(nical)? debt|refactor|\bdirty\b|\baudit\b/, "review"],
  [/\bship\b|deploy|release|open a pr\b|pull request|\bprs?\b|\bcommit(s|ted|ting)?\b|\bpush(ed|ing)?\b|\bbranch(es)?\b|\bmerge\b|worktree|sync.*repo/, "shipping"],
  [/architecture|system design|domain model|schema|router|routing|classifier|pipeline|\bmcp\b|plugin|adapter|orchestrat|\bsubagents?\b|\bwriter\b|\bauditor\b|\btauri\b|cloudflare|durable objects?|\bworkers?\b/, "architecture"],
  [/\bpc\b|on my (pc|computer|machine)|local (file|repo|workspace|folder|git)|astral[- ]?bridge|handoff|pro[- ]?context/, "pc-bridge"],
  [/\brea\b|reverse engineer|ghidra|jadx|\bapk\b|decompile|disassembl|binary analysis/, "rea"],
  [/save (this|research|memory|note)|research.{0,24}save|remember|recall|personal context|past chats?|previous (chat|session|conversation)|astral[- ]?cortex|folio|engram/, "memory"],
];
const CODING_FALLBACK_RE = /implement|coding|\bcode\b|script|function|module|class|\bcli\b|endpoint|feature|widen|improve|optimi[sz]|automate|hook|daemon|skill|\btauri\b|three\.?js|\bwebgl\b|cloudflare|durable objects?|\bworkers?\b/;

const MATH_DOMAIN_RE = /\bequations?\b|\bformulas?\b|\bcalculat(e|ion)\b|\bunit conver|\bdimensional|\bmath\b|\bverify[_ ]?math\b|\btrigonometr|\bbeam\b|\bstress\b|\bstrain\b|\bmoment\b|\bkn\b|\bmpa\b|\bpsi\b|\bksi\b|\bsqrt\b|\bsin\s*\(|\bcos\s*\(|\blog10\b|\btolerance\b|numerical verif/i;

export function detectDomainTools(task: string): Array<{ tool: string; reason: string }> {
  const hints: Array<{ tool: string; reason: string }> = [];
  if (MATH_DOMAIN_RE.test(task)) {
    hints.push({
      tool: "verify_math",
      reason: "Deterministic equation, multi-step formula, and SI/US engineering unit verification (zero LLM, zero eval).",
    });
  }
  return hints;
}

const DELEGATE_RE = /\bsubagents?\b|parallel agents?|delegate|orchestrat|multi[- ]?agent|team of agents|wave/i;

// Map each detected category to its canonical facet hint slugs so one high-scoring facet never starves another.
const FACET_ANCHORS: Record<string, string[]> = {
  planning: ["writing-plans", "brainstorming", "to-spec"],
  research: ["research-deep", "research-report", "literature-review", "research-workflow"],
  debugging: ["systematic-debugging"],
  testing: ["test-driven-development", "verification-before-completion"],
  design: ["ui-ux-pro-max", "hallmark", "impeccable", "taste-skill", "accessibility-engineering"],
  security: ["security-review"],
  review: ["review", "ponytail-audit", "ponytail-debt"],
  shipping: ["addyosmani/git-workflow-and-versioning", "gstack-ship", "verification-before-completion"],
  architecture: ["codebase-design", "improve-codebase-architecture", "mcp-builder", "subagent-driven-development"],
  coding: ["verification-before-completion", "ponytail-audit", "codebase-design"],
};

export function detectCategories(task: string): string[] {
  const text = task.toLowerCase();
  const out: string[] = [];
  for (const [pattern, cat] of CATEGORIES) if (pattern.test(text)) out.push(cat);
  const hasDomainCat = out.some((c) => c !== "pc-bridge" && c !== "rea" && c !== "memory");
  if (!hasDomainCat && CODING_FALLBACK_RE.test(text)) out.push("coding");
  return out;
}

const HINT = 8; // about two rare keywords: a skill that matches the task's own nouns can still beat an intent hint
const PREFERRED = 1.15; // wins over a near-equal overlap
const EXTRA = 2; // a stack or boost match
const ON_TOPIC = 4; // for a skill about the very language or product the task names
const OFF_TOPIC = 0.4; // for one about a language or product the task does not mention
/** For suggestions on every message: a few, and none when nothing really fits. */
export const SUGGEST = { limit: 3, atLeast: 7 };
// Words that say what to do and not what about (stemmed): they match hundreds of skills.
const VERBS = new Set(["mak", "creat", "writ", "add", "build", "new", "set", "up", "get", "want", "need", "help", "pleas", "some"]);
// Words of any conversation. They are rare among the skills, so that they would weigh the most, and say nothing.
const TALK = words(`all almost already also although always am another any anybody anymore anyone anything around away back bad because been
  before being best better between big bit both but came can cannot come comes could couldn day days did didn different do does doesn doing done
  don down during each early either else enough even ever every everybody everyone everything everywhere exactly far few fine first found
  full fully gave give gives go goes going gone good got great had happen happens hard has hasn have haven having he hello her here hey hi him his hour
  hours however if instead isn just keep keeps kept kind knew know known large last late later least left less let like little ll long look
  looks lot made many may maybe mean means meant might mind minute month months more morning most mostly much must myself never next nice night no
  nobody none nor not nothing now off often oh ok okay old once one only other others ourselves out over own part people perhaps person place
  please possible probably properly put quite rather re really right said same saw say says second see seen several shall she should
  shouldn simply since small so somebody someone something sometimes somewhere soon sorry still stuff such sure take taken takes tell than thank thanks
  their them then there these they thing things think third those though thought three through time times today together told tomorrow
  too took tried tries try turn two under understand until us used using usually ve very wait was wasn way ways week well went were what
  whatever whenever where whether which while who whole whom whose why will without won wont work worked works worse would wouldn wrong
  yeah year years yep yes yesterday yet yourself`);
// Languages, products and trades: a skill named after one is only for tasks that mention it.
const NICHE = words(`ios android swift swiftui kotlin compose dart flutter angular vue nuxt django laravel rails quarkus springboot jpa
  nestjs fastapi dotnet csharp fsharp cpp golang rust perl java php prisma mybatis mysql postgres clickhouse redis godot kubernetes docker
  terraform pytorch cisco homelab netmiko bgp healthcare hipaa defi evm prediction ito x402 visa yoruba bengali energy logistics customs carrier
  inventory returns videodb manim remotion gbrain ecc hermes openclaw nanoclaw deepseek nasiko uncloud ubicloud tinystruct mle
  recsys openalex pubmed uspto gget latex react nextjs vite bun typescript python taste ck jira slack caveman cavecrew ponytail superpowers
  poteto gstack codex benchmark models llm trading esign mailtrap fal exa roundhouse blender liquid foundation solidity nodejs`);
/** Other words for a niche. */
const ALSO: Record<string, string[]> = {
  ios: ["iphon", "ipad"], postgr: ["postgresql", "sql"], golang: ["go"], csharp: ["c"], cpp: ["c"], nextj: ["next"], docker: ["container", "containeriz"],
};
// Other names for what a skill is called.
const SAME: [RegExp, string][] = [[/\bend[ -]to[ -]end\b/g, "e2e"], [/\bexcel\b/g, "excel xlsx"]];

let seen = -1;
let df = new Map<string, number>(); // skills that have the word
let rare = new Map<string, number>(); // long-tail entries that have it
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
  if (rare.size) return; // the long tail is read once, at start
  for (const e of aas.values()) {
    for (const w of words(`${e.id} ${e.description ?? ""}`)) rare.set(w, (rare.get(w) ?? 0) + 1);
  }
}

// Learning from use (src/learn.ts gives the strengths, -1 to 1).
const BONUS = 0.3; // of the best textual score, at full strength: enough to reorder close candidates
const FLOOR = 4; // what the best textual score is taken to be when the text matches little
const OFTEN = 0.6; // from this strength a skill earns the last slot, with or without a textual match
const IGNORED = 0.1; // the most that offers nobody took up can cost

export type Learned = { strength: number; here?: boolean };
export type RouteOptions = {
  limit?: number;
  /** Only skills with a score this good, and none far behind the best: for suggestions nobody asked for. */
  atLeast?: number; stack?: string[]; boost?: string[];
  /** Skills opened together again and again: offered beside the picks, never picked for it. */
  partners?: Map<string, string[]>;
  learned?: Map<string, Learned>; onPick?: (chosen: Skill[]) => void;
  /** Optional overrides for manifest-driven MCP matching (defaults to packs.json + tool-manifest.json). */
  mcpServers?: Record<string, Pick<ServerConfig, "description">>;
  manifest?: Manifest;
  /** Auto-inline the primary matched skill's instructions inside routeText() (default: true). */
  inlinePrimary?: boolean;
};
type Match = { s: Skill; score: number; base: number; use: number; spelled: boolean; hinted: boolean };

const askedWords = (text: string) => words(SAME.reduce((t, [from, to]) => t.replace(from, to), text));

/**
 * How much a word says about a task: the rarer among the skills, the more. The thousands of long-tail descriptions are
 * counted too, so that an everyday word ("message", "clean") does not weigh a lot just because few skills here use it.
 */
export function weight(word: string) {
  stats();
  const here = (skills.size + 1) / ((df.get(word) ?? 0) + 1);
  const everywhere = (skills.size + aas.size + 1) / ((df.get(word) ?? 0) + (rare.get(word) ?? 0) + 1);
  return Math.log(1 + Math.min(here, everywhere));
}

let longtail: Set<string> | undefined; // words in the long tail's skill names: topics no routed skill may cover

/** The task's significant stemmed words plus detected category tags: safe to keep. */
export function taskWords(task: string) {
  refresh();
  stats();
  longtail ??= words([...aas.keys()].join(" "));
  const baseWords = [...askedWords(task.toLowerCase())]
    .filter((w) => w.length > 1 && !VERBS.has(w) && !TALK.has(w) && !/^\d+$/.test(w) && (df.has(w) || longtail!.has(w)))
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

/** Whether the task spells out a skill's whole name. One made of everyday words ("wait-what") has to stand there as is. */
function names(s: Skill, asked: Set<string>, text: string) {
  if (!s.slugWords.size || ![...s.slugWords].every((w) => asked.has(w))) return false;
  return ![...s.slugWords].every((w) => TALK.has(w) || VERBS.has(w)) || text.includes(base(s)) || text.includes(base(s).replaceAll("-", " "));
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
      if (TALK.has(w)) continue;
      if (s.words.has(w)) keywords += weight(w) * (VERBS.has(w) ? 0.3 : s.slugWords.has(w) ? 2 : 1);
      else if (boostWords?.has(w)) keywords += weight(w) * 0.9;
    }
    const hint = bonus.get(s.slug) ?? 0;
    const use = s.explicit ? 0 : learned?.get(s.slug)?.strength ?? 0; // explicit-only skills are never learned in
    const spelled = names(s, asked, text);
    if (hint + keywords < 2) { // a single very common word is not a match
      if (use >= OFTEN) matches.push({ s, score: 0, base: 0, use, spelled, hinted: false });
      continue;
    }
    // A long description matches many tasks by chance: broad skills count for less than specific ones.
    let score = hint + keywords / Math.sqrt(Math.max(0.6, s.words.size / average));
    // A task that spells out a skill's whole name ("database migrations") means that skill.
    if (s.slugWords.size > 1 && spelled) score += HINT;
    if (s.preferred) score *= PREFERRED;
    const niche = [...s.slugWords].filter((w) => NICHE.has(w));
    if (niche.some((w) => asked.has(w))) score += ON_TOPIC;
    else if (niche.length && !hint && !niche.some((w) => tech.has(w) || ALSO[w]?.some((n) => asked.has(n)))) score *= OFF_TOPIC;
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

/** Pick a focused set of distinct, non-competing skills across active facets + complementary synergy chains. */
const DEFAULT_MAX_PICKS = 5;
function pick(task: string, options: RouteOptions) {
  const categories = detectCategories(task);
  const ranked = rank(task, options);
  const chosen: Skill[] = [];
  const rest: Skill[] = [];
  const max = options.limit ?? DEFAULT_MAX_PICKS;
  const conflicts = (s: Skill) => options.limit === undefined && chosen.some((c) => competes(c, s));
  const top = ranked.reduce((best, m) => Math.max(best, m.base), 0);
  const multiFacet = categories.filter((c) => c !== "pc-bridge" && c !== "rea").length >= 2;
  const threshold = Math.max(4, top * 0.65);

  for (const { s, score, hinted, spelled } of ranked) {
    if (options.atLeast && !(score >= Math.max(options.atLeast, top * 0.5))) break; // the rest score lower still
    const close = options.limit !== undefined || !chosen.length || spelled || hinted || score >= threshold;
    if (chosen.length < max && close && !conflicts(s)) chosen.push(s);
    else rest.push(s);
    if (rest.length >= 25) break;
  }

  // Facet-balanced coverage: for multi-part tasks, ensure every active facet gets its best non-competing skill.
  if (options.limit === undefined && multiFacet && chosen.length < max) {
    for (const cat of categories) {
      if (chosen.length >= max) break;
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
  if (options.limit === undefined && (multiFacet || DELEGATE_RE.test(task)) && chosen.length < max) {
    const snapshot = [...chosen];
    for (const primary of snapshot) {
      if (chosen.length >= max) break;
      for (const companionSlug of SYNERGIES[primary.slug] ?? []) {
        if (chosen.length >= max) break;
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
  const tied = chosen.flatMap((c) => options.partners?.get(c.slug) ?? []).flatMap((slug) => skills.get(slug) ?? [])
    .filter((s) => !s.explicit && !chosen.includes(s) && !chosen.some((c) => competes(c, s))).slice(0, 2);
  const also = [...new Set([...tied, ...twins, ...rest])].slice(0, 3);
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

export interface MatchedMcpServer {
  server: string;
  description: string;
  tools: string[];
  score: number;
}

/** Manifest-driven MCP server matcher: reads packs.json + tool-manifest.json so any new MCP is routed automatically. */
export function matchMcpServers(
  task: string,
  categories: string[],
  options: Pick<RouteOptions, "mcpServers" | "manifest"> = {},
): MatchedMcpServer[] {
  const text = task.toLowerCase();
  const asked = askedWords(text);
  const serverDefs = options.mcpServers ?? loadPacks().servers;
  const manifest = options.manifest ?? readManifest();
  const matches: MatchedMcpServer[] = [];

  for (const [name, def] of Object.entries(serverDefs)) {
    const desc = def?.description ?? "";
    const entry = manifest[name];
    const tools = entry?.tools ?? [];
    const nameWords = words(name.replace(/[-_]/g, " "));
    const descWords = words(desc);

    let score = 0;
    const lowerName = name.toLowerCase();
    if (text.includes(lowerName) || text.includes(lowerName.replace(/-/g, " "))) {
      score += 10;
    }

    for (const w of asked) {
      if (TALK.has(w) || VERBS.has(w) || w.length < 3) continue;
      if (nameWords.has(w)) score += 4;
      else if (descWords.has(w)) score += 2.2;
    }

    // Score individual tools from tool-manifest.json
    const toolHits: Array<{ name: string; score: number }> = [];
    for (const t of tools) {
      const tWords = words(`${t.name.replace(/[_-]/g, " ")} ${t.description}`);
      let tScore = 0;
      if (text.includes(t.name.toLowerCase())) tScore += 8;
      for (const w of asked) {
        if (TALK.has(w) || VERBS.has(w) || w.length < 3) continue;
        if (tWords.has(w)) tScore += 1.5;
      }
      if (tScore >= 3) toolHits.push({ name: t.name, score: tScore });
    }
    toolHits.sort((a, b) => b.score - a.score);
    if (toolHits.length > 0) {
      score += Math.min(8, toolHits[0]!.score + toolHits.length * 0.5);
    }

    // Category synergy boosts using server metadata (no hardcoded server names)
    if ((categories.includes("pc-bridge") || categories.includes("rea")) && /\b(pc|workspace|bridge|rea|reverse|handoff)\b/i.test(`${name} ${desc}`)) {
      score += 6;
    }
    if (categories.includes("memory") && /\b(memory|cortex|engram|folio|session|recall|shelf)\b/i.test(`${name} ${desc}`)) {
      score += 6;
    }

    if (score >= 4.5) {
      const topTools = (toolHits.length ? toolHits.map((t) => t.name) : tools.map((t) => t.name)).slice(0, 4);
      matches.push({ server: name, description: desc, tools: topTools, score });
    }
  }

  return matches.sort((a, b) => b.score - a.score).slice(0, 3);
}

const INLINE_MAX_LINES = 120;
const INLINE_MAX_CHARS = 6000;

function inlineSkillBlock(skillPath: string, totalLines?: number): string | null {
  try {
    let text = readSkill(skillPath, 1, INLINE_MAX_LINES);
    let truncated = Boolean(totalLines && totalLines > INLINE_MAX_LINES);
    if (text.length > INLINE_MAX_CHARS) {
      text = text.slice(0, INLINE_MAX_CHARS).trimEnd();
      truncated = true;
    }
    const footer = truncated
      ? `\n\n[Truncated — call read_skill(path: "${skillPath}", startLine: ${INLINE_MAX_LINES + 1}) to load remaining instructions]`
      : "";
    return `## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW): ${skillPath}\n${text}${footer}`;
  } catch {
    return null;
  }
}

export function routeText(task: string, options: RouteOptions = {}) {
  const { chosen, also, categories } = pick(task, options);
  const mcpMatches = matchMcpServers(task, categories, options);

  // Automatic AAS long-tail fallback when curated primary packs have no match, followed by category anchor floor.
  let aasFallback: Array<{ path: string; summary: string }> = [];
  if (!chosen.length) {
    const rawLongtail = searchLongtail(task, 3);
    if (!rawLongtail.startsWith("No long-tail")) {
      aasFallback = rawLongtail.split("\n")
        .map((line) => {
          const idx = line.indexOf(" — ");
          return idx > 0 ? { path: line.slice(0, idx).trim(), summary: line.slice(idx + 3).trim() } : null;
        })
        .filter((x): x is { path: string; summary: string } => Boolean(x));
    }
    if (!aasFallback.length && categories.length) {
      for (const cat of categories) {
        const anchor = (FACET_ANCHORS[cat] ?? []).map((slug) => skills.get(slug)).find(Boolean);
        if (anchor) {
          chosen.push(anchor);
          break;
        }
      }
    }
  }

  if (!chosen.length && !aasFallback.length && !mcpMatches.length) {
    return "No skill matches this task. Try search_longtail for niche topics, or browse with fs_list.";
  }
  const often = (s: Skill) => {
    const use = options.learned?.get(s.slug);
    return use?.here && use.strength >= OFTEN ? " - often used in this project" : "";
  };

  const primarySkill = chosen[0];
  const primaryPath = primarySkill?.slug ?? aasFallback[0]?.path;
  const pickSlugs = chosen.length ? chosen.map((s) => s.slug) : aasFallback.map((a) => a.path);
  const mcpTag = mcpMatches.length ? ` | mcps: ${mcpMatches.map((m) => m.server).join(", ")}` : "";
  const autoTag = primaryPath && options.inlinePrimary !== false ? ` | auto_loaded: ${primaryPath}` : "";
  const header = `[Astral Router | categories: ${categories.join(", ") || "general"} | picks: ${pickSlugs.join(", ") || "none"}${autoTag}${mcpTag}]`;

  const blocks: string[] = [header];

  // Auto-load the #1 matched skill directly inline so NO MCP client can skip using a skill.
  if (primaryPath && options.inlinePrimary !== false) {
    const inlined = inlineSkillBlock(primaryPath, primarySkill?.lines);
    if (inlined) blocks.push(inlined);
  }

  // Remaining companion skills are REQUIRED (not optional suggestions).
  const companions = chosen.slice(1);
  if (companions.length) {
    blocks.push(
      `## REQUIRED COMPANION SKILLS — CALL read_skill NOW BEFORE EDITING OR ANSWERING:\n` +
      companions.map((s) => [
        `- ${s.slug} (${s.source}, ${s.lines} lines)${often(s)}`,
        `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
        `  SKILL_ROOT: ${s.root}`,
        `  read_skill path: ${s.slug}`,
      ].join("\n")).join("\n"),
    );
  } else if (aasFallback.length > 1) {
    blocks.push(
      `## REQUIRED COMPANION SKILLS (AAS LONG-TAIL) — CALL read_skill NOW:\n` +
      aasFallback.slice(1).map((a) => `- ${a.path}: ${a.summary}\n  read_skill path: ${a.path}`).join("\n"),
    );
  }

  // Preserve primary metadata line when inlinePrimary is disabled (e.g. compact callers).
  if (options.inlinePrimary === false && chosen.length) {
    blocks.push(...chosen.map((s) => [
      `${s.slug} (${s.source}, ${s.lines} lines)${often(s)}`,
      `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
      `  SKILL_ROOT: ${s.root}`,
      `  read_skill path: ${s.slug}`,
    ].join("\n")));
  }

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
  const friction = readToolFriction();
  for (const m of mcpMatches) {
    const toolHint = m.tools.length
      ? `tool: "${m.tools.join('" | "')}"`
      : `tool: "<tool_name>" (see list_bundled_tools(server: "${m.server}"))`;
    const heading = m.server === "astral-bridge" ? `Bridge route (${m.server}):` : `MCP route (${m.server}):`;
    const noisy = m.tools
      .map((t) => ({ name: t, errors: friction.get(t.toLowerCase()) ?? 0 }))
      .filter((x) => x.errors >= 5);
    const frictionNote = noisy.length
      ? `\n  Friction note: elevated recent errors on ${noisy.map((x) => `${x.name} (${x.errors})`).join(", ")} — double-check inputs.`
      : "";
    blocks.push(
      `${heading}\n` +
      `  ${m.description || "Bundled MCP server."}\n` +
      `  Use call_bundled_tool(server: "${m.server}", ${toolHint}, args: ...) directly.${frictionNote}`,
    );
  }
  for (const dt of detectDomainTools(task)) {
    blocks.push(`Built-in tool (${dt.tool}): ${dt.reason}`);
  }
  if (also.length) blocks.push(`Also available: ${also.map((s) => s.slug).join(", ")}`);
  return blocks.join("\n\n");
}
