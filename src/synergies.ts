// Curated skill relationships owned by Astral Router (survives upstream pack updates; 0 LLM calls).
// Defines competing conflict groups, complementary synergy chains, precision keyword boosts, and subagent role maps.

export const CONFLICT_GROUPS: string[][] = [
  ["taste-skill", "ui-ux-pro-max", "hallmark", "impeccable"],
  ["review", "ponytail-review", "caveman-review"],
  ["systematic-debugging", "ecc/diagnosing-bugs"],
  ["brainstorming", "office-hours"],
  ["test-driven-development", "ecc/tdd"],
  ["land-and-deploy", "gstack-ship"],
  ["research-deep", "deep-research/research", "agent-research/deep-research", "ecc/deep-research", "research"],
  ["codebase-design", "improve-codebase-architecture"],
];

// Complementary skills that strengthen a primary pick when the task's facets warrant a connected workflow.
export const SYNERGIES: Record<string, string[]> = {
  "brainstorming": ["writing-plans"],
  "writing-plans": ["verification-before-completion"],
  "executing-plans": ["verification-before-completion"],
  "systematic-debugging": ["verification-before-completion"],
  "test-driven-development": ["verification-before-completion"],
  "research-deep": ["research-report", "research-workflow"],
  "research-planning": ["literature-review", "experiment-design"],
  "literature-review": ["literature-search", "agent-research/citation-management"],
  "api-design": ["security-review"],
  "codebase-design": ["verification-before-completion"],
  "mcp-builder": ["security-review", "verification-before-completion"],
  "hallmark": ["accessibility-engineering"],
  "impeccable": ["accessibility-engineering"],
  "ui-ux-pro-max": ["accessibility-engineering"],
  "taste-skill": ["accessibility-engineering"],
  "subagent-driven-development": ["dispatching-parallel-agents", "verification-before-completion"],
};

// Precision keyword boosts for skills whose upstream descriptions miss common user phrasing.
export const TRIGGER_BOOSTS: Record<string, string[]> = {
  "writing-plans": ["plan", "roadmap", "milestone", "phases", "breakdown", "blueprint"],
  "research-deep": ["research", "investigate", "compare", "tradeoffs", "benchmark", "deep"],
  "research-report": ["report", "brief", "synthesis", "findings", "summary"],
  "research-planning": ["methodology", "protocol", "study", "hypothesis"],
  "literature-review": ["papers", "citations", "prior", "academic", "survey"],
  "github-research": ["repos", "repositories", "opensource", "stars"],
  "verification-before-completion": ["verify", "prove", "evidence", "check", "regression"],
  "hallmark": ["editorial", "craft", "website", "homepage"],
  "impeccable": ["polish", "audit", "critique", "spacing", "typography", "visual"],
  "subagent-driven-development": ["subagent", "subagents", "delegate", "parallel", "orchestrate", "workers"],
};

export type SubagentRole = {
  role: string;
  categories: string[];
  preferred: string[];
  bridge?: boolean;
};

// Role-scoped skill assignments for tasks delegated across subagents.
export const SUBAGENT_ROLES: SubagentRole[] = [
  {
    role: "Researcher",
    categories: ["research"],
    preferred: ["research-deep", "research-report", "literature-review", "github-research", "research-workflow"],
  },
  {
    role: "Planner / Architect",
    categories: ["planning", "architecture"],
    preferred: ["writing-plans", "brainstorming", "to-spec", "codebase-design", "research-planning"],
  },
  {
    role: "Implementer",
    categories: ["debugging", "testing"],
    preferred: ["systematic-debugging", "test-driven-development", "api-design", "mcp-builder", "executing-plans"],
  },
  {
    role: "UI / Design",
    categories: ["design"],
    preferred: ["impeccable", "hallmark", "ui-ux-pro-max", "taste-skill", "accessibility-engineering"],
  },
  {
    role: "Security Auditor",
    categories: ["security"],
    preferred: ["security-review"],
  },
  {
    role: "Verifier / Reviewer",
    categories: ["review", "shipping"],
    preferred: ["verification-before-completion", "review", "ponytail-audit", "gstack-ship"],
  },
  {
    role: "PC / REA Operator",
    categories: ["pc-bridge", "rea"],
    preferred: [],
    bridge: true,
  },
];
