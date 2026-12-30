// Fixed 5-Tier Skill Routing Invocation Hierarchy (0 LLM calls).
// Tier 1: Mandatory Coding & Writer Skills (never suppressed by conflicts or default cap).
// Tier 2: Category-Mandatory Floor (1-3 guaranteed real indexed skills per category + general).
// Tier 3: Task-Specific Ranked & Differentiated Specialists.
// Tier 4: Complementary Synergy Chains & Learned Lifts.
// Tier 5: AAS Long-Tail Fallback & Available Specialist Twins.
import { skills } from "./catalog";

export const TIER1_MANDATORY_CODING = [
  "improve-codebase-architecture",
  "software-architecture",
  "grug-brain-skill",
  "contrarian",
  "subagent-driven-development",
] as const;

export const TIER2_CATEGORY_FLOOR: Record<string, readonly string[]> = {
  general: ["contrarian", "grug-brain-skill", "verification-before-completion"],
  coding: ["software-architecture", "grug-brain-skill", "improve-codebase-architecture"],
  architecture: ["improve-codebase-architecture", "software-architecture", "grug-brain-skill"],
  planning: ["writing-plans", "contrarian", "grug-brain-skill"],
  research: ["research-deep", "research-report", "contrarian"],
  debugging: ["systematic-debugging", "grug-brain-skill", "verification-before-completion"],
  testing: ["test-driven-development", "verification-before-completion", "contrarian"],
  design: ["ui-ux-pro-max", "accessibility-engineering", "grug-brain-skill"],
  security: ["security-review", "contrarian", "verification-before-completion"],
  "bug-hunting": ["bug-bounty", "agentic-app-audit", "verification-before-completion"],
  "soc-defense": ["cybersecurity/building-incident-response-playbook", "aisoc-soc-playbooks", "contrarian"],
  review: ["review", "contrarian", "grug-brain-skill"],
  shipping: ["verification-before-completion", "addyosmani/git-workflow-and-versioning", "gstack-ship"],
  "pc-bridge": ["verification-before-completion", "grug-brain-skill"],
  rea: ["verification-before-completion", "contrarian"],
  memory: ["verification-before-completion", "grug-brain-skill"],
};

const TIER1_CATEGORIES = new Set(["coding", "architecture", "debugging", "testing"]);
const TIER1_PROMPT_RE = /\b(refactor\w*|writer|implement\w*|orchestrat\w*|subagent\w*|codebase|architect\w*|monolith|microservices?|pagination|(?:build|write|create|add|split|design)\s+(?:a|an|the|this)?\s*(?:[\w-]+\s+){0,3}(?:app|service|api|module|feature|tool|mcp|worker|cli|system|component|parser|query|endpoint|middleware|monolith|microservices?|helper\s+(?:function|class|module|script|to\s+parse)))\b/i;
const EXPLANATORY_RE = /\b(explain|teach|how does|how do|what is|what are|why does|why do|eli5|for beginners?|walk me through|ano ang|paano|bakit|ipaliwanag)\b/i;

const EXPLICIT_DESIGN_PATTERNS: [RegExp, string][] = [
  [/\bhallmark\b/i, "hallmark"],
  [/\bimpeccable\b/i, "impeccable"],
  [/\btaste[- ]?skill\b/i, "taste-skill"],
  [/\bfrontend[- ]?design[- ]?direction\b/i, "ecc/frontend-design-direction"],
  [/\bui[- ]?ux[- ]?pro[- ]?max\b/i, "ui-ux-pro-max"],
];

export function explicitDesignPick(task: string): string | undefined {
  for (const [re, slug] of EXPLICIT_DESIGN_PATTERNS) {
    if (re.test(task) && skills.has(slug)) return slug;
  }
  return undefined;
}

export function isExplanatoryPrompt(task: string): boolean {
  return EXPLANATORY_RE.test(task);
}

export function needsTier1Coding(categories: string[], task: string): boolean {
  return categories.some((c) => TIER1_CATEGORIES.has(c)) || TIER1_PROMPT_RE.test(task);
}

export type RoutingDepth = "light" | "standard" | "full";
export type InvocationStyle = "advisory" | "standard" | "mandatory";
export interface RoutingDepthDecision {
  depth: RoutingDepth;
  invocation: InvocationStyle;
  inlinePrimary: boolean;
  reason: string;
}

const FULL_CATEGORIES = new Set(["security", "bug-hunting", "soc-defense", "shipping", "pc-bridge", "rea"]);
const FORCE_FULL_RE = /\b(?:use\s+)?full\s+routing\b/i;
const FULL_PROMPT_RE = /\b(?:subagents?|parallel agents?|multi[- ]?agent|multi[- ]?file|across (?:multiple|several) files|pull request|\bpr\b|deploy\w*|release\s+(?:it|this|the)|orchestrat\w*|delegate|wave\s+\d+)\b/i;
const EXPLICIT_QUALIFIED_RE = /(?:^|[\s(["'])[a-z][a-z0-9_-]{1,30}\/[a-z0-9][a-z0-9_-]{0,60}(?:\/[a-z0-9][a-z0-9_-]{0,60})?(?=$|[\s,.;:!?)'"])/i;

const LIGHT_GREETING_RE = /^(?:hi+|hello+|hey+|yo|sup|howdy|greetings|good\s+(?:morning|afternoon|evening|night|day)|thanks?(?:\s+(?:you|a\s+lot|so\s+much|po))?|ty|thx|ok(?:ay)?|k|got\s+it|sounds?\s+good|sure|yes|yep|yeah|no|nope|nah|cool|nice|great|awesome|perfect|alright|bye|goodbye|see\s+(?:you|ya)|later|kamusta(?:\s+ka)?|kumusta(?:\s+ka)?|salamat(?:\s+po)?|oo|hindi|nice\s+one|all\s+good|never\s*mind|nvm)(?:[\s,!?.]+(?:hi+|hello+|hey+|thanks?(?:\s+you)?|po|bro|mate|team|there|everyone|how(?:'s|\s+is|\s+are)\s+(?:it\s+going|you)(?:\s+so\s+far)?|go\s+ahead|do\s+it(?:\s+later)?))*[\s!.?]*$/i;
const LIGHT_ARITHMETIC_RE = /^(?:what(?:'s|\s+is)\s+|calculate\s+|compute\s+|solve\s+)?(?:\d+(?:\.\d+)?%\s+of\s+\d+(?:\.\d+)?(?:\s*[+\-*/×÷^%]\s*\(?-?\d+(?:\.\d+)?\)?)*|\(?-?\d+(?:\.\d+)?\)?(?:\s*[+\-*/×÷^%]\s*\(?-?\d+(?:\.\d+)?\)?)+)(?:\s*=\s*\?)?[\s?.!]*$/i;
const LIGHT_FACT_RE = /^(?:what\s+(?:default\s+)?port\s+(?:is|does)\s+[\w-]+(?:\s+use)?|(?:what(?:'s|\s+is|\s+was|\s+are)\s+(?:the\s+)?|who(?:'s|\s+is|\s+was)\s+(?:the\s+)?|where(?:'s|\s+is)\s+|when\s+(?:is|was|did)\s+|which\s+)?(?:capital\s+of\s+[\p{L}\s'-]{2,40}|(?:president|prime\s+minister|king|queen|ceo)\s+of\s+[\p{L}\s'-]{2,40}|(?:default\s+)?port\s+(?:for|of)\s+[\w-]+|http\s+status\s+(?:code\s+)?\d{3}|population\s+of\s+[\p{L}\s'-]{2,40}|currency\s+of\s+[\p{L}\s'-]{2,40}|timezone\s+(?:of|in)\s+[\p{L}\s'-]{2,40}|color\s+of\s+[\p{L}\s'-]{2,30}|days?\s+in\s+(?:a\s+)?(?:year|month|week|\p{L}+)|hours?\s+in\s+(?:a\s+)?(?:day|week)|minutes?\s+in\s+(?:an?\s+)?hour|seconds?\s+in\s+(?:a\s+)?minute|boiling\s+point\s+of\s+water|freezing\s+point\s+of\s+water|speed\s+of\s+light|atomic\s+number\s+of\s+\p{L}+|year\s+(?:did|was)\s+[\p{L}\s'-]{3,40}))[\s?.!]*$/iu;
const LIGHT_TRANSLATION_RE = /^(?:translate\s+["']?[^"'\n]{1,60}["']?\s+(?:to|into)\s+[\p{L}\s'-]{2,30}|how\s+do\s+you\s+say\s+["']?[^"'\n]{1,60}["']?\s+in\s+[\p{L}\s'-]{2,30}|what\s+(?:is|does)\s+["']?[\p{L}\s'-]{1,40}["']?\s+(?:in|mean\s+in)\s+[\p{L}\s'-]{2,30})[\s?.!]*$/iu;
const LIGHT_NUMBER_RE = /^\d+(?:\.\d+)?[\s?.!]*$/;
const LIGHT_WORDS = new Set(
  (
    "hi hello hey yo sup howdy good morning afternoon evening night day thanks thank you ty thx ok okay k got it understood " +
    "sounds sure yes yep yeah no nope nah cool nice great awesome perfect alright fine bye goodbye see ya later " +
    "kamusta kumusta ka salamat po oo hindi nvm nevermind please do that this one second first last other file wait not meant " +
    "continue where left off need sleep now much better looks is are was were still working on done yet or did change just why " +
    "what how going so far like put back way quick sanity check the a an to for of in at by with and but from my your our me i " +
    "we they he she can could would should will all right im dont cant wont its thats whats hows also very really maybe well " +
    "then here there some more less stop pause resume hold sorry oops hmm hm oh ah uh go ahead"
  ).split(" "),
);

function isTinyConversationalPrompt(task: string): boolean {
  if (LIGHT_NUMBER_RE.test(task)) return true;
  if (isExplanatoryPrompt(task)) return false;
  const tokens = task.toLowerCase().replace(/[^a-z0-9'\s-]/g, " ").trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 14) return false;
  return tokens.every((t) => LIGHT_WORDS.has(t.replace(/['-]/g, "")));
}

/**
 * Deterministic 3-level routing depth classifier (0 LLM calls).
 * Keeps Tier 1–5 hierarchy and Zero-Empty-Route intact while eliminating imperative banner bloat on trivial prompts.
 */
export function classifyRoutingDepth(
  task: string,
  categories: string[],
  hasDirectMatch: boolean,
  options?: { forceFull?: boolean; hasNamedMcpOrTool?: boolean },
): RoutingDepthDecision {
  const trimmed = task.trim();
  if (options?.forceFull) {
    return { depth: "full", invocation: "mandatory", inlinePrimary: true, reason: "forceFull option" };
  }
  if (FORCE_FULL_RE.test(trimmed)) {
    return { depth: "full", invocation: "mandatory", inlinePrimary: true, reason: "explicit full routing override" };
  }
  if (needsTier1Coding(categories, trimmed)) {
    return { depth: "full", invocation: "mandatory", inlinePrimary: true, reason: "coding/architecture/debugging/testing task" };
  }
  if (categories.some((c) => FULL_CATEGORIES.has(c))) {
    return { depth: "full", invocation: "mandatory", inlinePrimary: true, reason: "high-rigor domain category" };
  }
  if (categories.length >= 2) {
    return { depth: "full", invocation: "mandatory", inlinePrimary: true, reason: "multi-facet task" };
  }
  if (FULL_PROMPT_RE.test(trimmed)) {
    return { depth: "full", invocation: "mandatory", inlinePrimary: true, reason: "orchestration/multi-file/PR/deploy request" };
  }

  const noNamedTarget = !options?.hasNamedMcpOrTool && !EXPLICIT_QUALIFIED_RE.test(trimmed);
  if (categories.length === 0 && noNamedTarget) {
    if (LIGHT_ARITHMETIC_RE.test(trimmed)) {
      return { depth: "light", invocation: "advisory", inlinePrimary: false, reason: "simple arithmetic" };
    }
    if (LIGHT_FACT_RE.test(trimmed)) {
      return { depth: "light", invocation: "advisory", inlinePrimary: false, reason: "quick single-fact lookup" };
    }
    if (LIGHT_TRANSLATION_RE.test(trimmed)) {
      return { depth: "light", invocation: "advisory", inlinePrimary: false, reason: "short translation" };
    }
    if (LIGHT_GREETING_RE.test(trimmed)) {
      return { depth: "light", invocation: "advisory", inlinePrimary: false, reason: "greeting or acknowledgement" };
    }
    if (!hasDirectMatch && isTinyConversationalPrompt(trimmed)) {
      return { depth: "light", invocation: "advisory", inlinePrimary: false, reason: "tiny conversational prompt" };
    }
  }

  return { depth: "standard", invocation: "standard", inlinePrimary: true, reason: "focused single-domain or explanatory request" };
}

export interface MandatoryResolution {
  tier1: string[];
  tier2: string[];
  ordered: string[];
  all: Set<string>;
}

/**
 * Resolves guaranteed Tier 1 and Tier 2 slugs for a task + detected categories.
 * Respects explicit user design choices (never injecting competing ui-ux-pro-max over hallmark/impeccable/taste-skill)
 * and keeps focused non-categorized doc/custom lookups lean while enforcing zero-empty-route via the general floor.
 */
export function resolveMandatorySlugs(
  categories: string[],
  task: string,
  hasDirectMatch: boolean,
): MandatoryResolution {
  const tier1: string[] = [];
  if (needsTier1Coding(categories, task)) {
    for (const slug of TIER1_MANDATORY_CODING) {
      if (skills.has(slug)) tier1.push(slug);
    }
  }

  const tier2: string[] = [];
  const pushT2 = (slug: string) => {
    if (skills.has(slug) && !tier2.includes(slug)) tier2.push(slug);
  };

  if (categories.length > 0) {
    const designPick = explicitDesignPick(task);
    const wantsDeploy = /\b(land-and-deploy|deploy|release\s+(it|this|the)|go\s+live)\b/i.test(task) && !/\b(gstack-ship|open a pr|pull request)\b/i.test(task);
    for (const cat of categories) {
      const floor = TIER2_CATEGORY_FLOOR[cat];
      if (!floor) continue;
      for (const slug of floor) {
        if (cat === "design" && slug === "ui-ux-pro-max" && designPick) {
          pushT2(designPick);
        } else if (cat === "shipping" && slug === "gstack-ship" && wantsDeploy && skills.has("land-and-deploy")) {
          pushT2("land-and-deploy");
        } else {
          pushT2(slug);
        }
      }
    }
  } else if (!hasDirectMatch || isExplanatoryPrompt(task)) {
    if (isExplanatoryPrompt(task)) pushT2("teach");
    for (const slug of TIER2_CATEGORY_FLOOR.general!) pushT2(slug);
  }

  const ordered: string[] = [];
  for (const slug of [...tier2, ...tier1]) {
    if (!ordered.includes(slug)) ordered.push(slug);
  }
  return { tier1, tier2, ordered, all: new Set(ordered) };
}

/** Verifies every configured Tier 1 and Tier 2 slug exists in the live catalog. */
export function verifyHierarchyIntegrity(): { ok: boolean; missing: string[]; total: number } {
  const checked = new Set<string>([...TIER1_MANDATORY_CODING, "teach"]);
  for (const list of Object.values(TIER2_CATEGORY_FLOOR)) {
    for (const slug of list) checked.add(slug);
  }
  const missing = [...checked].filter((slug) => !skills.has(slug));
  return { ok: missing.length === 0, missing, total: checked.size };
}
