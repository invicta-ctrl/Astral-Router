// Deterministic routing accuracy benchmark & multi-skill / subagent verification (0 LLM calls).
import { skills } from "../src/catalog";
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
};

const CASES: Case[] = [
  {
    name: "Focused doc task stays lean",
    task: "create a docx report",
    mustInclude: ["docx"],
  },
  {
    name: "Multi-facet build (plan + UI + security + tests + verify)",
    task: "plan and build a secure oauth dashboard UI with unit tests and verify before shipping",
    mustInclude: ["writing-plans", "security-review", "test-driven-development", "verification-before-completion"],
    mustNotBoth: [["hallmark", "impeccable"], ["ui-ux-pro-max", "taste-skill"]],
    expectSubagents: ["Planner / Architect", "UI / Design", "Security Auditor", "Implementer"],
  },
  {
    name: "Deep research + report workflow",
    task: "do deep research and write a comprehensive research report comparing local-first databases",
    mustInclude: ["research-deep", "research-report"],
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
    mustInclude: ["subagent-driven-development", "research-deep"],
    expectSubagents: ["Researcher", "PC / REA Operator"],
    expectBridge: true,
  },
  {
    name: "Debugging + verification synergy",
    task: "debug a flaky worker test and verify the fix with unit tests",
    mustInclude: ["systematic-debugging", "test-driven-development", "verification-before-completion"],
    mustNotBoth: [["systematic-debugging", "ecc/diagnosing-bugs"]],
  },
  {
    name: "Design craft never loads competing design skills",
    task: "design a clean landing page with hallmark",
    mustInclude: ["hallmark"],
    mustNotBoth: [["hallmark", "ui-ux-pro-max"], ["hallmark", "taste-skill"], ["hallmark", "impeccable"]],
  },
];

let failed = 0;
for (const c of CASES) {
  const picks = route(c.task).map((s) => s.slug);
  const text = routeText(c.task);
  const errors: string[] = [];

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
    `${r.shown.toFixed(1)} shown on average, quiet on small talk ${r.quiet}/${r.smallTalk}`);
}
console.log(`Routing benchmark: ${CASES.length - failed}/${CASES.length} passed`);
if (failed > 0) process.exit(1);
