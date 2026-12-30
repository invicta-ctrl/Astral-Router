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
