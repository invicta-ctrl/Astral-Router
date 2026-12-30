// Curated skill relationships owned by Astral Router (survives upstream pack updates; 0 LLM calls).
// Defines competing conflict groups, complementary synergy chains, precision keyword boosts, and subagent role maps.

export const CONFLICT_GROUPS: string[][] = [
  ["taste-skill", "ui-ux-pro-max", "hallmark", "impeccable", "ecc/frontend-design-direction"],
  ["review", "ponytail-review", "caveman-review", "mstack/code-review"],
  ["systematic-debugging", "ecc/diagnosing-bugs"],
  ["brainstorming", "office-hours"],
  ["test-driven-development", "ecc/tdd"],
  ["land-and-deploy", "gstack-ship"],
  ["research-deep", "deep-research/research", "agent-research/deep-research", "ecc/deep-research", "research"],
  ["bug-bounty", "ecc/security-bounty-hunter"],
  ["security-review", "addyosmani/security-and-hardening"],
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
  "codebase-design": ["improve-codebase-architecture", "verification-before-completion"],
  "improve-codebase-architecture": ["software-architecture", "grug-brain-skill", "verification-before-completion"],
  "software-architecture": ["improve-codebase-architecture", "grug-brain-skill"],
  "mcp-builder": ["security-review", "verification-before-completion"],
  "hallmark": ["accessibility-engineering"],
  "impeccable": ["accessibility-engineering"],
  "ui-ux-pro-max": ["accessibility-engineering"],
  "taste-skill": ["accessibility-engineering"],
  "subagent-driven-development": ["dispatching-parallel-agents", "verification-before-completion"],
  "bug-bounty": ["triage-validation", "verification-before-completion"],
  "agentic-app-audit": ["mcp-server-audit", "llm-redteam", "verification-before-completion"],
  "mcp-server-audit": ["agentic-app-audit", "verification-before-completion"],
  "cybersecurity/building-incident-response-playbook": ["aisoc-soc-playbooks", "contrarian"],
  "aisoc-soc-playbooks": ["cybersecurity/building-incident-response-playbook", "contrarian"],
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
  "software-architecture": ["ddd", "solid", "hexagonal", "clean", "boundaries", "domain", "architecture"],
  "improve-codebase-architecture": ["deepen", "refactor", "modules", "coupling", "cohesion", "architecture"],
  "grug-brain-skill": ["grug", "simplicity", "simple", "complexity", "overengineered", "minimal"],
  "contrarian": ["contrarian", "challenge", "assumptions", "adversarial", "critique", "devil"],
  "bug-bounty": ["bounty", "hackerone", "bugcrowd", "recon", "pentest", "exploit", "burp"],
  "agentic-app-audit": ["agentic", "llm", "prompt", "injection", "redteam", "tool"],
  "mcp-server-audit": ["mcp", "audit", "poisoning", "tools", "server"],
  "aisoc-soc-playbooks": ["aisoc", "soc", "siem", "triage", "alert", "mitre", "playbook"],
  "cybersecurity/building-incident-response-playbook": ["incident", "response", "ransomware", "containment", "forensics", "playbook", "siem"],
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
    preferred: ["research-deep", "research-report", "literature-review", "github-research", "research-workflow", "contrarian"],
  },
  {
    role: "Planner / Architect",
    categories: ["planning", "architecture"],
    preferred: [
      "improve-codebase-architecture",
      "software-architecture",
      "grug-brain-skill",
      "contrarian",
      "writing-plans",
      "brainstorming",
      "to-spec",
      "codebase-design",
      "research-planning",
    ],
  },
  {
    role: "Implementer",
    categories: ["coding", "debugging", "testing"],
    preferred: [
      "improve-codebase-architecture",
      "software-architecture",
      "grug-brain-skill",
      "contrarian",
      "subagent-driven-development",
      "systematic-debugging",
      "test-driven-development",
      "api-design",
      "mcp-builder",
      "executing-plans",
    ],
  },
  {
    role: "UI / Design",
    categories: ["design"],
    preferred: ["impeccable", "hallmark", "ui-ux-pro-max", "taste-skill", "accessibility-engineering", "grug-brain-skill"],
  },
  {
    role: "Cybersecurity / Bug-Hunter",
    categories: ["security", "bug-hunting"],
    preferred: ["security-review", "bug-bounty", "agentic-app-audit", "mcp-server-audit", "verification-before-completion"],
  },
  {
    role: "SOC / Incident Responder",
    categories: ["soc-defense"],
    preferred: ["cybersecurity/building-incident-response-playbook", "aisoc-soc-playbooks", "contrarian", "verification-before-completion"],
  },
  {
    role: "Verifier / Reviewer",
    categories: ["review", "shipping"],
    preferred: ["verification-before-completion", "review", "contrarian", "grug-brain-skill", "ponytail-audit", "gstack-ship"],
  },
  {
    role: "PC / REA Operator",
    categories: ["pc-bridge", "rea"],
    preferred: [],
    bridge: true,
  },
];
