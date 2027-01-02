// Task routing: facet-aware scoring, Fixed 5-Tier Hierarchy, deterministic duplicate differentiation,
// complementary synergy chains, and subagent role delegation (0 LLM calls).
import { getAasRareStats, getCachedSkillDf, hasAasKeyWord, hasCustomSkills, readSkill, refresh, searchLongtail, type Skill, skills, version, words } from "./catalog";
import { areOverlapping, type CandidateMatch, differentiateCandidates, hasBoundedToken } from "./differentiation";
import { classifyRoutingDepth, type InvocationStyle, resolveMandatorySlugs, type RoutingDepth, type RoutingDepthDecision, TIER2_CATEGORY_FLOOR } from "./hierarchy";
export { classifyRoutingDepth, type InvocationStyle, type RoutingDepth, type RoutingDepthDecision };
import { readToolFriction } from "./learn";
import { cortexSeparatedContext } from "./memory/cortex-readonly";
import { type ServerConfig, servers as defaultServers } from "./packs";
import { type Manifest, readManifest } from "./proxy/manifest";
import { SUBAGENT_ROLES, SYNERGIES, TRIGGER_BOOSTS } from "./synergies";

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
  [/\b(bug[- ]?bount(y|ies)|hackerone|bugcrowd|pentest\w*|penetration test\w*|burp\s*suite|exploit\w*)\b/, "bug-bounty bb-methodology redteam-mindset"],
  [/\bidor\b|broken object level|\bbola\b/, "hunt-idor bug-bounty"],
  [/\bssrf\b|server[- ]side request forgery/, "hunt-ssrf bug-bounty"],
  [/\bxss\b|cross[- ]site scripting/, "hunt-xss bug-bounty"],
  [/\bsqli\b|sql injection/, "hunt-sqli bug-bounty"],
  [/\bauth[- ]?bypass\b|authentication bypass/, "hunt-auth-bypass bug-bounty"],
  [/\bweb2[- ]?recon\b|\breconnaissance\b|subdomain enum/, "web2-recon bug-bounty"],
  [/\bmcp[- ]?(?:server[- ]?)?audit\b|tool poisoning/, "mcp-server-audit agentic-app-audit"],
  [/\bllm[- ]?red[- ]?team\w*\b|prompt injection|jailbreak/, "llm-redteam agentic-app-audit"],
  [/\bagentic[- ]?(?:app[- ]?)?audit\b|agent security audit/, "agentic-app-audit mcp-server-audit"],
  [/\b(siem|\bsoc\b|alert triage|aisoc|soc playbook|ransomware|containment|mitre\s*att&ck|incident response|threat hunt\w*|yara|forensics)\b/, "cybersecurity/building-incident-response-playbook aisoc-soc-playbooks"],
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
  [/architecture|refactor|(restructure|structure) (it|the code|our code|this)/, "improve-codebase-architecture software-architecture codebase-design"],
  [/\b(software architecture|clean architecture|hexagonal|\bddd\b|domain[- ]driven|\bsolid\b)\b/, "software-architecture improve-codebase-architecture"],
  [/\b(grug|keep it simple|too complex|over[- ]?complicated|unnecessary complexity)\b/, "grug-brain-skill"],
  [/\b(contrarian|devil.?s advocate|challenge (my|this|our) assumption|stress[- ]?test (my|this|our) plan)\b/, "contrarian"],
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
  [/debug|\bbugs?\b|flaky|crash|failing|broken|stack ?trace|diagnos|\bfix(es|ed|ing)?\b|\berrors?\b|timeout|outage|\b530\b|watchdog|troubleshoot|incident(?! response)|(?:error|crash|incident|failure|fail|outage|fault|disaster|rollback)\s+recover|\brecover(?:s|ed|ing)?\s+(?:from|after)\b/, "debugging"],
  [/\btdd\b|test[- ]driven|unit tests?|\btests?\b|\be2e\b|playwright|pytest|vitest|coverage|verif(y|ication)|regression/, "testing"],
  [/\bui\b|\bux\b|front.?end|dashboard|landing page|web ?site|web ?page|accessib|a11y|css|three\.?js|\bwebgl\b/, "design"],
  [/\b(bug[- ]?bount(y|ies)|red[- ]?team\w*|idor|ssrf|xss|sqli|sql injection|auth[- ]?bypass|web3 audit|smart contract audit|exploit\w*|pentest\w*|penetration test\w*|burp\s*suite|hackerone|bugcrowd|mcp[- ]?(?:server[- ]?)?audit|llm[- ]?red[- ]?team\w*|agentic[- ]?(?:app[- ]?)?audit|bug[- ]?chain\w*|web2[- ]?recon|reconnaissance|pii[- ]?hunter|prompt injection|tool poisoning)\b/, "bug-hunting"],
  [/\b(siem|\bsoc\b|alert triage|mitre\s*att&ck|att&ck|incident response|digital forensics|forensics|threat hunt\w*|yara|sigma rules?|ransomware|containment|aisoc|soc playbook|splunk|sentinel|kql|edr|xdr|threat intel\w*)\b/, "soc-defense"],
  [/secur|vulnerab|secrets?\b|authenticat|authoriz|oauth|owasp|harden(ing)?|\bleak(s|ed|ing)?\b|\bpii\b|credential|token|redac|sanitize|prompt injection|tool poisoning/, "security"],
  [/code review|review.*(diff|\bpr\b|pull request|changes|code)|\bdiffs?\b|inspect.*(diff|changes|code|file)|bloat|tech(nical)? debt|refactor|\bdirty\b|\baudit\b/, "review"],
  [/\bship\b|deploy|release|open a pr\b|pull request|\bprs?\b|\bcommit(s|ted|ting)?\b|\bpush(ed|ing)?\b|\bbranch(es)?\b|\bmerge\b|worktree|sync.*repo/, "shipping"],
  [/architecture|system design|domain model|schema|router|routing|classifier|pipeline|\bmcp\b|plugin|adapter|orchestrat|\bsubagents?\b|\bwriter\b|\bauditor\b|\btauri\b|cloudflare|durable objects?|\bworkers?\b/, "architecture"],
  [/\bpc\b|on my (pc|computer|machine)|local (file|repo|workspace|folder|git)|astral[- ]?bridge|handoff|pro[- ]?context/, "pc-bridge"],
  [/\brea\b|reverse engineer|ghidra|jadx|\bapk\b|decompile|disassembl|binary analysis/, "rea"],
  [/save (this|research|memory|note)|research.{0,24}save|remember|recall|personal context|past chats?|previous (chat|session|conversation)|astral[- ]?cortex|folio|engram/, "memory"],
];
const CODING_FALLBACK_RE = /\b(implement\w*|coding|code|script|function|module|class|cli|endpoint|feature|widen|improve|optimi[sz]\w*|automate|hook|daemon|skill|tauri|webgl|cloudflare|durable objects?|workers?|rest\s+api|graphql\s+api|(?:rest|grpc|api|web|backend|micro|http)\s+service|(?:python|ts|js|node|go|rust|code|csv|json)\s+helper|helper\s+(?:function|class|module|script)|parse|parser|component|microservices?|monolith|pagination|(?:sql|db|database|table|graphql)\s+query|query\s+(?:plan|builder|optimi\w*|paginat\w*)|sql|postgres\w*|mysql|sqlite|redis|python|typescript|javascript|golang|rust|react|vue|angular|svelte|nextjs|nodejs|fastapi|django|laravel|spring|express)\b|three\.?js/;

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
  "bug-hunting": ["bug-bounty", "agentic-app-audit", "mcp-server-audit", "hunt-idor", "hunt-ssrf", "hunt-xss", "hunt-sqli", "hunt-auth-bypass", "llm-redteam"],
  "soc-defense": ["cybersecurity/building-incident-response-playbook", "aisoc-soc-playbooks"],
  review: ["review", "ponytail-audit", "ponytail-debt"],
  shipping: ["addyosmani/git-workflow-and-versioning", "gstack-ship", "verification-before-completion"],
  architecture: ["improve-codebase-architecture", "software-architecture", "codebase-design", "mcp-builder", "subagent-driven-development"],
  coding: ["software-architecture", "improve-codebase-architecture", "grug-brain-skill", "verification-before-completion", "ponytail-audit"],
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
/** For suggestions on every message: concise hook picks (never empty thanks to Zero-Empty-Route floor). */
export const SUGGEST = { limit: 3, atLeast: 7 };
// Words that say what to do and not what about (stemmed): they match hundreds of skills.
const VERBS = new Set(["mak", "creat", "chang", "writ", "add", "build", "new", "set", "up", "get", "want", "need", "help", "pleas", "some"]);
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
  yeah year years yep yes yesterday yet yourself s t d m`); // s t d m: what is left of "it's", "don't", "I'd", "I'm"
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
const SAME: [RegExp, string][] = [[/\blanding pages?\b/g, "web page"], [/\bend[ -]to[ -]end\b/g, "e2e"], [/\bexcel\b/g, "excel xlsx"]];

let seen = -1;
let df: Record<string, number> = Object.create(null); // skills that have the word (pack baseline)
let customDf: Record<string, number> = Object.create(null); // delta for custom/ skills (avoids copying 7,500 keys)
let wordToSkills: Map<string, Skill[]> | null = null; // lazily built on 2nd rank() call so 1-shot hooks skip Set allocation
let rankCallsForVersion = 0;
let rare: Record<string, number> | null = null; // long-tail entries that have it
let aasTotal = 0;
let average = 1;

const TRIGGER_BOOST_WORDS = new Map<string, Set<string>>(
  Object.entries(TRIGGER_BOOSTS).map(([slug, list]) => [slug, words(list.join(" "))]),
);

function skillWordCount(s: Skill): number {
  return s._wordsCount !== undefined ? s._wordsCount : s.words.size;
}

function skillHasWord(s: Skill, w: string, padded: string): boolean {
  return s._wordsPadded !== undefined ? s._wordsPadded.includes(padded) : s.words.has(w);
}

function skillHasSlugWord(s: Skill, w: string, padded: string): boolean {
  return s._slugWordsPadded !== undefined ? s._slugWordsPadded.includes(padded) : s.slugWords.has(w);
}

function skillSlugWordCount(s: Skill): number {
  if (s._slugWordsPadded === undefined) return s.slugWords.size;
  const trimmed = s._slugWordsPadded.trim();
  if (!trimmed) return 0;
  let count = 1;
  for (let i = 0; i < trimmed.length; i++) if (trimmed.charCodeAt(i) === 32) count++;
  return count;
}

function stats() {
  if (seen === version) return;
  seen = version;
  wordToSkills = null;
  rankCallsForVersion = 0;

  const cachedDf = getCachedSkillDf();
  if (cachedDf) {
    // Zero-copy reference to cached pack df; only accumulate tiny custom/ delta when custom skills exist.
    df = cachedDf.df;
    customDf = Object.create(null);
    let total = cachedDf.average * cachedDf.packCount;
    if (hasCustomSkills()) {
      for (const s of skills.values()) {
        if (s.source !== "custom") continue;
        total += s.words.size;
        for (const w of s.words) customDf[w] = (customDf[w] ?? 0) + 1;
      }
    }
    average = total / (skills.size || 1);
  } else {
    df = Object.create(null);
    customDf = Object.create(null);
    let total = 0;
    for (const s of skills.values()) {
      total += s.words.size;
      for (const w of s.words) df[w] = (df[w] ?? 0) + 1;
    }
    average = total / (skills.size || 1);
  }
  if (rare !== null) return; // populated once from cached/lazy AAS word stats
  const aasStats = getAasRareStats();
  rare = aasStats.rare;
  aasTotal = aasStats.count;
}

function ensureWordIndex(): Map<string, Skill[]> {
  if (wordToSkills) return wordToSkills;
  wordToSkills = new Map();
  for (const s of skills.values()) {
    const raw = s._wordsPadded;
    if (raw !== undefined) {
      const trimmed = raw.trim();
      if (trimmed) {
        for (const w of trimmed.split(" ")) {
          const list = wordToSkills.get(w);
          if (list) list.push(s);
          else wordToSkills.set(w, [s]);
        }
      }
    } else {
      for (const w of s.words) {
        const list = wordToSkills.get(w);
        if (list) list.push(s);
        else wordToSkills.set(w, [s]);
      }
    }
    const boostSet = TRIGGER_BOOST_WORDS.get(s.slug);
    if (boostSet) {
      for (const w of boostSet) {
        if (skillHasWord(s, w, ` ${w} `)) continue;
        const list = wordToSkills.get(w);
        if (list) list.push(s);
        else wordToSkills.set(w, [s]);
      }
    }
  }
  return wordToSkills;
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
  learned?: Map<string, Learned>;
  onPick?: (chosen: Skill[], meta?: { hasDirectMatch: boolean; depth?: RoutingDepth; categories?: string[] }) => void;
  /** Optional overrides for manifest-driven MCP matching (defaults to packs.json + tool-manifest.json). */
  mcpServers?: Record<string, Pick<ServerConfig, "description">>;
  manifest?: Manifest;
  /** Auto-inline the primary matched skill's instructions inside routeText() (default: true). */
  inlinePrimary?: boolean;
  /** Force full 5-tier mandatory routing regardless of prompt complexity. */
  forceFull?: boolean;
  /** Optional project slug to scope separated `[PROJECT_EVIDENCE]` and `[AGENT_MEMORY]` injection. */
  projectSlug?: string;
  /** Optional override for read-only Cortex DB path (used in tests). */
  cortexDbPath?: string | null;
  /** Set false to omit separated Cortex context blocks from routeText(). */
  injectContext?: boolean;
};

const askedWords = (text: string) => words(SAME.reduce((t, [from, to]) => t.replace(from, to), text));

/**
 * How much a word says about a task: the rarer among the skills, the more. The thousands of long-tail descriptions are
 * counted too, so that an everyday word ("message", "clean") does not weigh a lot just because few skills here use it.
 */
export function weight(word: string) {
  stats();
  const d = (Object.hasOwn(df, word) ? df[word]! : 0) + (Object.hasOwn(customDf, word) ? customDf[word]! : 0);
  const r = rare && Object.hasOwn(rare, word) ? rare[word]! : 0;
  const here = (skills.size + 1) / (d + 1);
  const everywhere = (skills.size + aasTotal + 1) / (d + r + 1);
  return Math.log(1 + Math.min(here, everywhere));
}

/** The task's significant stemmed words plus detected category tags: safe to keep. */
export function taskWords(task: string) {
  refresh();
  stats();
  const baseWords = [...askedWords(task.toLowerCase())]
    .filter((w) => w.length > 1 && !VERBS.has(w) && !TALK.has(w) && !/^\d+$/.test(w) && (Object.hasOwn(df, w) || Object.hasOwn(customDf, w) || hasAasKeyWord(w)))
    .slice(0, 35);
  const cats = detectCategories(task).map((c) => `cat:${c}`);
  return [...new Set([...baseWords, ...cats])].slice(0, 40);
}

function learn(matches: CandidateMatch[]) {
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

const base = (s: Skill) => s.slug.slice(s.slug.lastIndexOf("/") + 1);

const QUALIFIED_BONUS = 48; // guarantees an explicit <pack>/<slug> always wins over bare rivals

/** Whether the task spells out a skill's whole name. One made of everyday words ("wait-what") has to stand there as is. */
function names(s: Skill, asked: Set<string>, text: string) {
  if (!skillSlugWordCount(s)) return false;
  const sw = s._slugWordsPadded !== undefined ? s._slugWordsPadded.trim().split(" ") : [...s.slugWords];
  if (!sw.every((w) => asked.has(w))) return false;
  return !sw.every((w) => TALK.has(w) || VERBS.has(w)) || text.includes(base(s)) || text.includes(base(s).replaceAll("-", " "));
}

/** Every matching skill, best first (1-shot fast string scan for hooks; inverted word index on repeat queries). */
function rank(task: string, { stack = [], boost = [], learned }: RouteOptions) {
  refresh();
  stats();
  rankCallsForVersion++;
  const text = task.toLowerCase();
  const asked = askedWords(text);
  const askedList: Array<{ w: string; padded: string; wt: number; verb: boolean }> = [];
  for (const w of asked) {
    if (TALK.has(w)) continue;
    askedList.push({ w, padded: ` ${w} `, wt: weight(w), verb: VERBS.has(w) });
  }
  const tech = words(stack.join(" "));
  const bonus = new Map<string, number>();
  for (const [pattern, slugs] of HINTS) {
    if (pattern.test(text)) slugs.split(" ").forEach((slug, i) => bonus.set(slug, (bonus.get(slug) ?? 0) + HINT - i));
  }
  const prose = PROSE.test(text);
  const qualifiedTokens = text.includes("/")
    ? new Set((text.match(/[a-z0-9._-]+\/[a-z0-9._/-]+/g) ?? []).map((t) => t.replace(/[.,;:!?)'"]+$/, "")))
    : null;

  let iterable: Iterable<Skill>;
  if (rankCallsForVersion >= 2) {
    const idx = ensureWordIndex();
    const candidates = new Set<Skill>();
    for (let i = 0; i < askedList.length; i++) {
      const list = idx.get(askedList[i]!.w);
      if (list) for (let j = 0; j < list.length; j++) candidates.add(list[j]!);
    }
    if (qualifiedTokens) {
      for (const tok of qualifiedTokens) {
        const s = skills.get(tok);
        if (s) candidates.add(s);
      }
    }
    for (const slug of bonus.keys()) {
      const s = skills.get(slug);
      if (s) candidates.add(s);
    }
    if (learned?.size) {
      for (const [slug, l] of learned) {
        if (l.strength >= OFTEN) {
          const s = skills.get(slug);
          if (s) candidates.add(s);
        }
      }
    }
    iterable = candidates;
  } else {
    iterable = skills.values();
  }

  const matches: CandidateMatch[] = [];
  for (const s of iterable) {
    const qualifiedMatch = qualifiedTokens !== null && s.slug.includes("/") && qualifiedTokens.has(s.slug.toLowerCase()) && hasBoundedToken(text, s.slug.toLowerCase());
    if (s.explicit && !prose && !qualifiedMatch && !text.includes(s.slug.toLowerCase())) continue;
    let keywords = 0;
    const boostWords = TRIGGER_BOOST_WORDS.get(s.slug);
    for (let i = 0; i < askedList.length; i++) {
      const { w, padded, wt, verb } = askedList[i]!;
      if (skillHasWord(s, w, padded)) keywords += wt * (verb ? 0.3 : skillHasSlugWord(s, w, padded) ? 2 : 1);
      else if (boostWords?.has(w)) keywords += wt * 0.9;
    }
    const hint = bonus.get(s.slug) ?? 0;
    const use = s.explicit ? 0 : learned?.get(s.slug)?.strength ?? 0; // explicit-only skills are never learned in
    if (!qualifiedMatch && hint + keywords < 2) { // a single very common word is not a match
      if (use >= OFTEN) matches.push({ s, score: 0, base: 0, use, spelled: names(s, asked, text), hinted: false });
      continue;
    }
    const spelled = qualifiedMatch || names(s, asked, text);
    // A long description matches many tasks by chance: broad skills count for less than specific ones.
    let score = hint + keywords / Math.sqrt(Math.max(0.6, skillWordCount(s) / average));
    if (qualifiedMatch) score += QUALIFIED_BONUS;
    // A task that spells out a skill's whole name ("database migrations") means that skill.
    if (skillSlugWordCount(s) > 1 && spelled) score += HINT;
    if (s.preferred) score *= PREFERRED;
    let nicheHit = false;
    let nicheAny = false;
    let nicheTech = false;
    if (s._slugWordsPadded !== undefined) {
      const sw = s._slugWordsPadded.trim();
      if (sw) {
        for (const w of sw.split(" ")) {
          if (!NICHE.has(w)) continue;
          nicheAny = true;
          if (asked.has(w)) { nicheHit = true; break; }
          if (tech.has(w) || ALSO[w]?.some((n) => asked.has(n))) nicheTech = true;
        }
      }
    } else {
      for (const w of s.slugWords) {
        if (!NICHE.has(w)) continue;
        nicheAny = true;
        if (asked.has(w)) { nicheHit = true; break; }
        if (tech.has(w) || ALSO[w]?.some((n) => asked.has(n))) nicheTech = true;
      }
    }
    if (nicheHit) score += ON_TOPIC;
    else if (nicheAny && !hint && !qualifiedMatch && !nicheTech) score *= OFF_TOPIC;
    if (tech.size) {
      for (const w of tech) {
        if (skillHasWord(s, w, ` ${w} `)) { score += EXTRA; break; }
      }
    }
    if (boost.includes(s.source)) score += EXTRA;
    matches.push({ s, score, base: score, use, spelled, hinted: hint > 0 });
  }
  if (learned?.size) learn(matches);
  return matches.sort((a, b) => b.score - a.score || a.s.slug.localeCompare(b.s.slug));
}

function competes(a: Skill, b: Skill): boolean {
  return areOverlapping(a, b);
}

/** Pick a focused set of distinct, non-competing skills enforcing the Fixed 5-Tier Hierarchy & Zero-Empty-Route law. */
export const DEFAULT_MAX_PICKS = 8;

function pick(task: string, options: RouteOptions) {
  const categories = detectCategories(task);
  const ranked = rank(task, options);
  const hasDirectMatch = ranked.some((m) => m.base > 0);
  const mandatory = resolveMandatorySlugs(categories, task, hasDirectMatch);

  // Differentiate overlapping candidates deterministically (Tier 1 & Tier 2 mandatory skills are never suppressed).
  const diffInput = options.atLeast !== undefined && options.atLeast > 0
    ? ranked.filter((m) => m.score >= options.atLeast! * 0.5 || mandatory.all.has(m.s.slug))
    : ranked;
  const { winners, suppressed, differentiationNotes } = differentiateCandidates(
    diffInput,
    categories,
    task,
    mandatory.all,
    options.learned,
  );
  const pool = options.limit !== undefined && !options.atLeast ? ranked : winners;

  const chosen: Skill[] = [];
  const rest: Skill[] = [];
  const max = options.limit !== undefined
    ? options.limit
    : Math.max(DEFAULT_MAX_PICKS, mandatory.ordered.length + 4);
  const conflicts = (s: Skill) =>
    options.limit === undefined && !mandatory.all.has(s.slug) && chosen.some((c) => !mandatory.all.has(c.slug) ? competes(c, s) : competes(c, s));
  // Mandatory slugs not chosen yet keep their places, so that they never push the total past max.
  const room = () => options.limit !== undefined
    ? max - chosen.length
    : max - chosen.length - mandatory.ordered.filter((slug) => skills.has(slug) && !chosen.some((c) => c.slug === slug)).length;
  const top = pool.reduce((best, m) => Math.max(best, m.base), 0);
  const multiFacet = categories.filter((c) => c !== "pc-bridge" && c !== "rea").length >= 2;
  const threshold = Math.max(4, top * 0.65);

  for (const { s, score, hinted, spelled } of pool) {
    if (options.atLeast && !(score >= Math.max(options.atLeast, top * 0.5))) break; // the rest score lower still
    const close = options.limit !== undefined || !chosen.length || spelled || hinted || mandatory.all.has(s.slug) || score >= threshold;
    if ((mandatory.all.has(s.slug) ? chosen.length < max : room() > 0) && close && !conflicts(s)) chosen.push(s);
    else rest.push(s);
    if (rest.length >= 25) break;
  }

  // Facet-balanced coverage: for multi-part tasks, ensure every active facet gets its best non-competing skill.
  if (options.limit === undefined && multiFacet && room() > 0) {
    for (const cat of categories) {
      if (room() <= 0) break;
      const anchors = FACET_ANCHORS[cat];
      if (!anchors?.length) continue;
      if (chosen.some((c) => anchors.includes(c.slug))) continue;
      const bestForFacet = pool.find((m) => anchors.includes(m.s.slug) && m.score >= 3 && !conflicts(m.s));
      if (bestForFacet) {
        chosen.push(bestForFacet.s);
        const idx = rest.indexOf(bestForFacet.s);
        if (idx >= 0) rest.splice(idx, 1);
      }
    }
  }

  // Tier 1 & Tier 2 Mandatory Hierarchy enforcement:
  // - Default route_task (limit === undefined): guarantee EVERY Tier 1 & Tier 2 mandatory slug is included (never suppressed).
  // - Explicit limit (e.g. SUGGEST hook): respect limit strictly, filling remaining/empty slots from mandatory floor.
  if (options.limit === undefined) {
    for (const slug of mandatory.ordered) {
      const s = skills.get(slug);
      if (!s || chosen.includes(s)) continue;
      chosen.push(s);
      const idx = rest.indexOf(s);
      if (idx >= 0) rest.splice(idx, 1);
    }
  } else if (chosen.length === 0) {
    const floorSlugs = mandatory.ordered.length ? mandatory.ordered : [...TIER2_CATEGORY_FLOOR.general!];
    for (const slug of floorSlugs) {
      if (chosen.length >= max) break;
      const s = skills.get(slug);
      if (s && !chosen.includes(s)) chosen.push(s);
    }
  }

  // Complementary synergy chains: when a multi-part or workflow task picks a primary skill, pair its non-competing companion.
  if (options.limit === undefined && (multiFacet || DELEGATE_RE.test(task)) && chosen.length < max) {
    const snapshot = [...chosen];
    for (const primary of snapshot) {
      if (chosen.length >= max) break;
      for (const companionSlug of SYNERGIES[primary.slug] ?? []) {
        if (chosen.length >= max) break;
        const companion = skills.get(companionSlug);
        if (!companion || chosen.includes(companion) || conflicts(companion)) continue;
        const matched = pool.some((m) => m.s === companion && m.score >= 2);
        if (matched || DELEGATE_RE.test(task) || companionSlug === "verification-before-completion") {
          chosen.push(companion);
          const idx = rest.indexOf(companion);
          if (idx >= 0) rest.splice(idx, 1);
        }
      }
    }
  }

  // Often-used non-competing skills for this project/category are lifted in automatically.
  const lifts = pool.filter((m) => m.use >= OFTEN && !chosen.includes(m.s) && !conflicts(m.s)).sort((a, b) => b.use - a.use);
  for (const lift of lifts) {
    if (conflicts(lift.s)) continue;
    const last = pool.find((m) => m.s === chosen.at(-1));
    const full = chosen.length >= max;
    if (!full || (max > 1 && last && !last.spelled && !mandatory.all.has(last.s.slug) && last.use < lift.use)) {
      if (full) rest.unshift(chosen.pop()!);
      chosen.push(lift.s);
      if (rest.includes(lift.s)) rest.splice(rest.indexOf(lift.s), 1);
      if (options.limit !== undefined) break;
    }
  }

  // HARD ZERO-EMPTY-ROUTE INVARIANT: route() ALWAYS returns >= 1 real indexed skill.
  if (chosen.length === 0) {
    for (const slug of TIER2_CATEGORY_FLOOR.general!) {
      if (chosen.length >= Math.max(1, max)) break;
      const s = skills.get(slug);
      if (s && !chosen.includes(s)) chosen.push(s);
    }
  }

  const depthDecision = classifyRoutingDepth(task, categories, hasDirectMatch, { forceFull: options.forceFull });
  if (depthDecision.depth === "light") {
    const generalFallback = TIER2_CATEGORY_FLOOR.general!
      .map((slug) => skills.get(slug))
      .filter((s): s is Skill => Boolean(s));
    if (generalFallback.length) {
      chosen.length = 0;
      chosen.push(...generalFallback.slice(0, Math.max(1, max)));
    }
  }
  options.onPick?.(chosen, { hasDirectMatch, depth: depthDecision.depth, categories });

  const chosenSet = new Set(chosen.map((s) => s.slug));
  const activeDiffNotes = differentiationNotes.filter((n) => chosenSet.has(n.winner)).slice(0, 4);
  const suppressedSkills = suppressed.map((m) => m.s).filter((s) => !chosen.includes(s));
  const twins = [...suppressedSkills, ...rest].filter((r) => chosen.some((c) => base(c) === base(r)));
  const tied = chosen.flatMap((c) => options.partners?.get(c.slug) ?? []).flatMap((slug) => skills.get(slug) ?? [])
    .filter((s) => !s.explicit && !chosen.includes(s) && !chosen.some((c) => competes(c, s))).slice(0, 2);
  const also = [...new Set([...tied, ...twins, ...suppressedSkills, ...rest])].filter((s) => !chosen.includes(s)).slice(0, 3);
  return { chosen, also, categories, hasDirectMatch, differentiationNotes: activeDiffNotes, depthDecision };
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

type IndexedMcpServer = {
  name: string;
  lowerName: string;
  spacedName: string;
  desc: string;
  metaText: string;
  nameWords: Set<string>;
  descWords: Set<string>;
  tools: Array<{ name: string; lowerName: string; words: Set<string> }>;
};

let mcpIndexCache: {
  serverDefs: Record<string, Pick<ServerConfig, "description">>;
  manifest: Manifest;
  indexed: IndexedMcpServer[];
} | null = null;

function getIndexedMcpServers(
  serverDefs: Record<string, Pick<ServerConfig, "description">>,
  manifest: Manifest,
): IndexedMcpServer[] {
  if (mcpIndexCache && mcpIndexCache.serverDefs === serverDefs && mcpIndexCache.manifest === manifest) {
    return mcpIndexCache.indexed;
  }
  const indexed: IndexedMcpServer[] = [];
  for (const [name, def] of Object.entries(serverDefs)) {
    const desc = def?.description ?? "";
    const tools = (manifest[name]?.tools ?? []).map((t) => ({
      name: t.name,
      lowerName: t.name.toLowerCase(),
      words: words(`${t.name.replace(/[_-]/g, " ")} ${t.description}`),
    }));
    const lowerName = name.toLowerCase();
    indexed.push({
      name,
      lowerName,
      spacedName: lowerName.replace(/-/g, " "),
      desc,
      metaText: `${name} ${desc}`,
      nameWords: words(name.replace(/[-_]/g, " ")),
      descWords: words(desc),
      tools,
    });
  }
  mcpIndexCache = { serverDefs, manifest, indexed };
  return indexed;
}

/** Manifest-driven MCP server matcher: reads packs.json + tool-manifest.json so any new MCP is routed automatically. */
export function matchMcpServers(
  task: string,
  categories: string[],
  options: Pick<RouteOptions, "mcpServers" | "manifest"> = {},
): MatchedMcpServer[] {
  const text = task.toLowerCase();
  const asked = [...askedWords(text)].filter((w) => !TALK.has(w) && !VERBS.has(w) && w.length >= 3);
  const serverDefs = options.mcpServers ?? defaultServers;
  const manifest = options.manifest ?? readManifest();
  const indexed = getIndexedMcpServers(serverDefs, manifest);
  const matches: MatchedMcpServer[] = [];

  for (const srv of indexed) {
    let score = 0;
    if (text.includes(srv.lowerName) || text.includes(srv.spacedName)) {
      score += 10;
    }

    for (const w of asked) {
      if (srv.nameWords.has(w)) score += 4;
      else if (srv.descWords.has(w)) score += 2.2;
    }

    // Score individual tools from tool-manifest.json
    const toolHits: Array<{ name: string; score: number }> = [];
    for (const t of srv.tools) {
      let tScore = 0;
      if (text.includes(t.lowerName)) tScore += 8;
      for (const w of asked) {
        if (t.words.has(w)) tScore += 1.5;
      }
      if (tScore >= 3) toolHits.push({ name: t.name, score: tScore });
    }
    toolHits.sort((a, b) => b.score - a.score);
    if (toolHits.length > 0) {
      score += Math.min(8, toolHits[0]!.score + toolHits.length * 0.5);
    }

    // Category synergy boosts using server metadata (no hardcoded server names)
    if ((categories.includes("pc-bridge") || categories.includes("rea")) && /\b(pc|workspace|bridge|rea|reverse|handoff)\b/i.test(srv.metaText)) {
      score += 6;
    }
    if (categories.includes("memory") && /\b(memory|cortex|engram|folio|session|recall|shelf)\b/i.test(srv.metaText)) {
      score += 6;
    }

    if (score >= 4.5) {
      const topTools = (toolHits.length ? toolHits.map((t) => t.name) : srv.tools.map((t) => t.name)).slice(0, 4);
      matches.push({ server: srv.name, description: srv.desc, tools: topTools, score });
    }
  }

  return matches.sort((a, b) => b.score - a.score).slice(0, 3);
}

const INLINE_MAX_LINES = 120;
const INLINE_MAX_CHARS = 6000;

function inlineSkillBlock(skillPath: string, totalLines?: number): string | null {
  try {
    let text = readSkill(skillPath, 1, INLINE_MAX_LINES);
    let nextLine = INLINE_MAX_LINES + 1;
    let truncated = Boolean(totalLines && totalLines > INLINE_MAX_LINES);
    if (text.length > INLINE_MAX_CHARS) {
      const cut = text.slice(0, INLINE_MAX_CHARS).trimEnd();
      const bodyStart = cut.indexOf("\n");
      const bodyShown = bodyStart >= 0 ? cut.slice(bodyStart + 1) : "";
      const shownLines = bodyShown ? bodyShown.split("\n").length : 1;
      nextLine = totalLines ? Math.min(totalLines, Math.max(1, shownLines)) : Math.max(1, shownLines);
      text = cut;
      truncated = true;
    }
    const footer = truncated
      ? `\n\n[Truncated — call read_skill(path: "${skillPath}", startLine: ${nextLine}) to load remaining instructions]`
      : "";
    return `## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW): ${skillPath}\n${text}${footer}`;
  } catch {
    return null;
  }
}

export function routeText(task: string, options: RouteOptions = {}) {
  const { chosen, also, categories, hasDirectMatch, differentiationNotes, depthDecision } = pick(task, options);
  const mcpMatches = matchMcpServers(task, categories, options);
  const domainTools = detectDomainTools(task);
  const effectiveDepth: RoutingDepthDecision =
    !options.forceFull && depthDecision.depth === "light" && (mcpMatches.length > 0 || domainTools.length > 0)
      ? { depth: "standard", invocation: "standard", inlinePrimary: true, reason: "named MCP or built-in tool" }
      : depthDecision;

  if (effectiveDepth.depth === "light") {
    if (!chosen.length) {
      return `[Astral Router | depth: light | invocation: advisory | categories: ${categories.join(", ") || "general"}]\n\nNo skill packs are installed, so nothing can be routed. Run: bun run add check`;
    }
    const pickSlugs = chosen.map((s) => s.slug);
    const catLabel = categories.join(", ") || "general";
    const header = `[Astral Router | depth: light | invocation: advisory | categories: ${catLabel} | picks: ${pickSlugs.join(", ")}]`;
    return `${header}\n\nAdvisory (light): optional skills available if needed: ${pickSlugs.slice(0, 3).join(", ")}. Answer directly unless deeper workflow is needed.`;
  }

  // Automatic AAS long-tail fallback when curated primary packs had no direct match on a non-categorized niche query.
  // Only search AAS when the prompt contains a meaningful non-conversation term (>= 4 chars) so small talk ("hi", "ok")
  // cleanly lands on the Tier 2 general floor without loading the 4MB AAS index.
  let aasFallback: Array<{ path: string; summary: string }> = [];
  const hasNicheTerm = !hasDirectMatch && categories.length === 0 && [...askedWords(task.toLowerCase())].some((w) => w.length >= 4 && !TALK.has(w) && !VERBS.has(w));
  if (hasNicheTerm) {
    try {
      const rawLongtail = searchLongtail(task, 3);
      if (!rawLongtail.startsWith("No long-tail")) {
        aasFallback = rawLongtail.split("\n")
          .map((line) => {
            const idx = line.indexOf(" — ");
            return idx > 0 ? { path: line.slice(0, idx).trim(), summary: line.slice(idx + 3).trim() } : null;
          })
          .filter((x): x is { path: string; summary: string } => Boolean(x));
      }
    } catch {
      // AAS unavailable: Tier 2 general floor in `chosen` already satisfies Zero-Empty-Route.
    }
  }

  const often = (s: Skill) => {
    const use = options.learned?.get(s.slug);
    return use?.here && use.strength >= OFTEN ? " - often used in this project" : "";
  };

  // When an AAS long-tail specialist directly matched an uncovered niche query, auto-load it as primary
  // while keeping the Tier 2 general floor skills as required companions.
  const useAasPrimary = aasFallback.length > 0;
  const primarySkill = useAasPrimary ? undefined : chosen[0];
  // Only a checkout without any skill pack has no floor skill to fall back on: say so instead of crashing.
  if (!useAasPrimary && !primarySkill) {
    return `[Astral Router | categories: ${categories.join(", ") || "general"}]\n\nNo skill packs are installed, so nothing can be routed. Run: bun run add check`;
  }
  const primaryPath = useAasPrimary ? aasFallback[0]!.path : primarySkill!.slug;
  const pickSlugs = useAasPrimary
    ? [...aasFallback.map((a) => a.path), ...chosen.map((s) => s.slug)]
    : chosen.map((s) => s.slug);

  const shouldInline = effectiveDepth.inlinePrimary && options.inlinePrimary !== false;
  const mcpTag = mcpMatches.length ? ` | mcps: ${mcpMatches.map((m) => m.server).join(", ")}` : "";
  const autoTag = shouldInline ? ` | auto_loaded: ${primaryPath}` : "";
  const header = `[Astral Router | depth: ${effectiveDepth.depth} | invocation: ${effectiveDepth.invocation} | categories: ${categories.join(", ") || "general"} | picks: ${pickSlugs.join(", ")}${autoTag}${mcpTag}]`;

  const blocks: string[] = [header];

  // Auto-load the #1 matched skill directly inline so NO MCP client can skip using a skill.
  if (shouldInline) {
    const inlined = inlineSkillBlock(primaryPath, primarySkill?.lines);
    if (inlined) blocks.push(inlined);
  }

  // Remaining companion skills: mandatory in full depth, helpful companions in standard depth.
  const companions = useAasPrimary ? chosen : chosen.slice(1);
  if (companions.length) {
    const heading = effectiveDepth.depth === "full"
      ? "## REQUIRED COMPANION SKILLS — CALL read_skill NOW BEFORE EDITING OR ANSWERING:"
      : "## COMPANION SKILLS (load with read_skill if helpful):";
    blocks.push(
      `${heading}\n` +
      companions.map((s) => [
        `- ${s.slug} (${s.source}, ${s.lines} lines)${often(s)}`,
        `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
        `  SKILL_ROOT: ${s.root}`,
        `  read_skill path: ${s.slug}`,
      ].join("\n")).join("\n"),
    );
  }
  if (useAasPrimary && aasFallback.length > 1) {
    const heading = effectiveDepth.depth === "full"
      ? "## REQUIRED COMPANION SKILLS (AAS LONG-TAIL) — CALL read_skill NOW:"
      : "## COMPANION SKILLS (AAS LONG-TAIL):";
    blocks.push(
      `${heading}\n` +
      aasFallback.slice(1).map((a) => `- ${a.path}: ${a.summary}\n  read_skill path: ${a.path}`).join("\n"),
    );
  }

  // Preserve primary metadata line when inlinePrimary is disabled (e.g. compact callers).
  if (!shouldInline && chosen.length) {
    blocks.push(...chosen.map((s) => [
      `${s.slug} (${s.source}, ${s.lines} lines)${often(s)}`,
      `  ${s.description.length > 200 ? s.description.slice(0, 197) + "..." : s.description}`,
      `  SKILL_ROOT: ${s.root}`,
      `  read_skill path: ${s.slug}`,
    ].join("\n")));
  }

  if (differentiationNotes.length) {
    blocks.push(
      `Differentiation:\n` +
      differentiationNotes.map((n) =>
        `  - winner: ${n.winner} [reason: ${n.reason}] | specialists available: ${n.specialists.join(", ")}`,
      ).join("\n"),
    );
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
  for (const dt of domainTools) {
    blocks.push(`Built-in tool (${dt.tool}): ${dt.reason}`);
  }
  if (options.injectContext !== false) {
    const domainHint = categories[0] ?? undefined;
    const ctx = cortexSeparatedContext(options.projectSlug, domainHint, options.cortexDbPath);
    if (ctx.available && !ctx.blocked && ctx.formatted) {
      blocks.push(ctx.formatted);
    }
  }
  if (also.length) blocks.push(`Also available: ${also.map((s) => s.slug).join(", ")}`);
  return blocks.join("\n\n");
}
