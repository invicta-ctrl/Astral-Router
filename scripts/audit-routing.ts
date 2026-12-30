// Deterministic routing accuracy benchmark, 5-tier hierarchy, routing depth, differentiation & zero-empty-route audit (0 LLM calls).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const __auditCortexDir = mkdtempSync(join(tmpdir(), "router-audit-cortex-"));
process.env.ASTRAL_CORTEX_HOME = __auditCortexDir;
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
process.on("exit", () => {
  try { rmSync(__auditCortexDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

import { skills } from "../src/catalog";
import { type RoutingDepth, TIER1_MANDATORY_CODING, verifyHierarchyIntegrity } from "../src/hierarchy";
import { route, routeText, SUGGEST } from "../src/router";
import { CONFLICT_GROUPS } from "../src/synergies";
import { HELD, score, TUNE } from "./routing-cases";

type Case = {
  name: string;
  task: string;
  mustInclude: string[];
  mustNotBoth?: [string, string][];
  expectSubagents?: string[];
  expectBridge?: boolean;
  expectDifferentiation?: boolean;
  expectDepth?: RoutingDepth;
};

const CASES: Case[] = [
  {
    name: "Focused doc task stays lean",
    task: "create a docx report",
    mustInclude: ["docx"],
    expectDepth: "standard",
  },
  {
    name: "Zero-empty-route on trivial greeting (light advisory)",
    task: "hi",
    mustInclude: ["contrarian", "grug-brain-skill", "verification-before-completion"],
    expectDepth: "light",
  },
  {
    name: "Zero-empty-route on explanatory Taglish question",
    task: "ano ang idempotency sa distributed systems?",
    mustInclude: ["teach", "contrarian", "grug-brain-skill", "verification-before-completion"],
    expectDepth: "standard",
  },
  {
    name: "Tier 1 mandatory coding & writer skills on architecture/coding task",
    task: "refactor the authentication module architecture and implement clean domain boundaries",
    mustInclude: [...TIER1_MANDATORY_CODING],
  },
  {
    name: "Multi-facet build (plan + UI + security + tests + verify)",
    task: "plan and build a secure oauth dashboard UI with unit tests and verify before shipping",
    mustInclude: ["writing-plans", "security-review", "test-driven-development", "verification-before-completion", ...TIER1_MANDATORY_CODING],
    mustNotBoth: [["hallmark", "impeccable"], ["ui-ux-pro-max", "taste-skill"]],
    expectSubagents: ["Planner / Architect", "UI / Design", "Cybersecurity / Bug-Hunter", "Implementer"],
  },
  {
    name: "Deep research + report workflow",
    task: "do deep research and write a comprehensive research report comparing local-first databases",
    mustInclude: ["research-deep", "research-report", "contrarian"],
    mustNotBoth: [["research-deep", "deep-research/research"], ["research-deep", "ecc/deep-research"]],
  },
  {
    name: "Academic literature review + experiment design",
    task: "conduct a literature review and experiment design for retrieval evaluation",
    mustInclude: ["literature-review", "experiment-design"],
  },
  {
    name: "Subagent delegation with PC/REA access",
    task: "use parallel subagents to do deep research on architecture, inspect local repo on my pc, and run rea binary analysis",
    mustInclude: ["subagent-driven-development", "research-deep", ...TIER1_MANDATORY_CODING],
    expectSubagents: ["Researcher", "PC / REA Operator"],
    expectBridge: true,
  },
  {
    name: "Debugging + verification synergy + Tier 1",
    task: "debug a flaky worker test and verify the fix with unit tests",
    mustInclude: ["systematic-debugging", "test-driven-development", "verification-before-completion", ...TIER1_MANDATORY_CODING],
    mustNotBoth: [["systematic-debugging", "ecc/diagnosing-bugs"]],
  },
  {
    name: "Design craft respects explicit hallmark pick without competing ui-ux-pro-max",
    task: "design a clean landing page with hallmark",
    mustInclude: ["hallmark", "accessibility-engineering", "grug-brain-skill"],
    mustNotBoth: [["hallmark", "ui-ux-pro-max"], ["hallmark", "taste-skill"], ["hallmark", "impeccable"]],
    expectDifferentiation: true,
  },
  {
    name: "Category-scoped star differentiation picks ui-ux-pro-max over taste-skill on landing page",
    task: "design a landing page",
    mustInclude: ["ui-ux-pro-max", "accessibility-engineering", "grug-brain-skill"],
    mustNotBoth: [["ui-ux-pro-max", "taste-skill"], ["ui-ux-pro-max", "hallmark"]],
    expectDifferentiation: true,
  },
  {
    name: "Offensive Web2 bug bounty & IDOR/SSRF specialist routing",
    task: "hunt IDOR and SSRF vulnerabilities for a HackerOne bug bounty engagement",
    mustInclude: ["bug-bounty", "hunt-idor", "hunt-ssrf", "agentic-app-audit", "verification-before-completion"],
    mustNotBoth: [["bug-bounty", "ecc/security-bounty-hunter"]],
  },
  {
    name: "Agentic AI & MCP server red-team security audit",
    task: "audit MCP server and LLM agentic app for prompt injection and tool poisoning",
    mustInclude: ["mcp-server-audit", "agentic-app-audit", "bug-bounty", "security-review", "verification-before-completion"],
    expectSubagents: ["Cybersecurity / Bug-Hunter"],
  },
  {
    name: "SOC defense, SIEM alert triage & ransomware incident response playbook",
    task: "triage SIEM alerts with MITRE ATT&CK and execute ransomware incident response playbook",
    mustInclude: ["cybersecurity/building-incident-response-playbook", "aisoc-soc-playbooks", "contrarian"],
  },
];

let failed = 0;

// 1. Verify 100% of Tier 1 and Tier 2 slugs exist in live catalog
const integrity = verifyHierarchyIntegrity();
if (!integrity.ok) {
  failed++;
  console.error(`FAIL [Hierarchy Integrity]: missing slugs: ${integrity.missing.join(", ")}`);
} else {
  console.log(`PASS [Hierarchy Integrity] -> ${integrity.total}/${integrity.total} Tier 1 & Tier 2 slugs indexed`);
}

for (const c of CASES) {
  const picks = route(c.task).map((s) => s.slug);
  const text = routeText(c.task);
  const errors: string[] = [];

  if (picks.length === 0) errors.push("empty route (violates Zero-Empty-Route law)");
  if (text.includes("No skill matches") || text.includes("picks: none")) errors.push("routeText emitted empty/none dead-end");
  if (c.expectDepth === "light") {
    if (!text.includes("depth: light | invocation: advisory")) errors.push("missing light advisory header");
    if (text.includes("auto_loaded:")) errors.push("light prompt must not auto-inline skill");
    if (/MANDATORY|CALL read_skill NOW|call route_task BEFORE acting/i.test(text)) errors.push("light prompt emitted imperative banner");
  } else {
    if (c.expectDepth && !text.includes(`depth: ${c.expectDepth}`)) errors.push(`expected depth: ${c.expectDepth}`);
    if (!text.includes("auto_loaded:")) errors.push("missing auto_loaded primary skill");
  }

  for (const req of c.mustInclude) {
    if (!picks.includes(req)) errors.push(`missing "${req}"`);
  }
  for (const [a, b] of c.mustNotBoth ?? []) {
    if (picks.includes(a) && picks.includes(b)) errors.push(`competing pair loaded: ${a} + ${b}`);
  }
  for (const group of CONFLICT_GROUPS) {
    const present = group.filter((g) => picks.includes(g));
    if (present.length > 1) errors.push(`conflict group violated: ${present.join(", ")}`);
  }
  for (const role of c.expectSubagents ?? []) {
    if (!text.includes(`- ${role}:`)) errors.push(`missing subagent role "${role}"`);
  }
  if (c.expectBridge && !text.includes("Bridge route (astral-bridge)")) {
    errors.push("missing Bridge route directive");
  }
  if (c.expectDifferentiation && !text.includes("Differentiation:")) {
    errors.push("missing Differentiation block");
  }

  if (errors.length) {
    failed++;
    console.error(`FAIL [${c.name}]: ${errors.join("; ")} | picks=[${picks.join(", ")}]`);
  } else {
    console.log(`PASS [${c.name}] -> [${picks.join(", ")}]`);
  }
}

/** Skills among the suggestions for a task in the words of their own description. */
const reachable = [...skills.values()].filter((s) => !s.explicit && s.description);
const reached = reachable.filter((s) => route(s.description.slice(0, 300), SUGGEST).includes(s)).length;
console.log(`\nOwn description: ${reached}/${reachable.length} skills suggested for a task in their own words`);
for (const [name, cases] of [["tuned on", TUNE], ["kept aside", HELD]] as const) {
  const r = score(cases);
  console.log(`Everyday requests (${name}): first ${r.first}/${r.total}, suggested ${r.suggested}/${r.total}, route_task ${r.routed}/${r.total}, ` +
    `${r.shown.toFixed(1)} shown on average, general-floored small talk ${r.generalFloored}/${r.smallTalk}, zero-empty ${r.zeroEmpty}/${cases.length}`);
  if (r.zeroEmpty !== cases.length) {
    failed++;
    console.error(`FAIL [Zero-Empty-Route on ${name}]: ${r.zeroEmpty}/${cases.length}`);
  }
}
console.log(`Routing benchmark: ${CASES.length + 1 - failed}/${CASES.length + 1} passed`);
if (failed > 0) process.exit(1);
