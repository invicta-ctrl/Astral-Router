// Realistic requests and the skills that would serve them, for scripts/audit-routing.ts. Every task is invented.
// `want`: any one of these is a good pick. `want: []`: small talk or a follow-up, where offering a skill is noise.
// The scoring in src/router.ts was tuned on TUNE only. HELD was written before any tuning and is only ever counted:
// when you change the scoring, do not look at which HELD case failed, or it stops saying anything.
import { route, SUGGEST } from "../src/router";

export type Case = { task: string; want: string[] };

const DEBUG = ["systematic-debugging", "mstack/diagnosing-bugs", "addyosmani/debugging-and-error-recovery", "principles/fix-root-causes"];
const PLAN = ["writing-plans", "addyosmani/planning-and-task-breakdown", "to-spec", "autoplan", "gstack/plan-eng-review", "wayfinder", "gstack/spec"];
const DESIGN = ["ui-ux-pro-max", "taste-skill", "hallmark", "impeccable", "anthropics/frontend-design", "ecc/frontend-design-direction", "ui-styling", "addyosmani/frontend-ui-engineering", "ecc/make-interfaces-feel-better", "ui-ux-pro-max/design"];
const REVIEW = ["review", "ponytail-review", "mstack/code-review", "addyosmani/code-review-and-quality"];
const SHIP = ["gstack-ship", "land-and-deploy", "mstack/pr", "ponytail-task-to-pr", "superpowers/finishing-a-development-branch"];
const RESEARCH = ["research-deep", "research", "deep-research/research", "agent-research/deep-research", "ecc/deep-research", "ecc/research-ops", "research-report"];

export const TUNE: Case[] = [
  // fixing things
  { task: "the login page keeps crashing after I update the app, can you find out why", want: DEBUG },
  { task: "it worked yesterday but now the sync button does nothing. please fix it", want: DEBUG },
  { task: "tests pass on my computer but fail in github actions", want: [...DEBUG, "addyosmani/ci-cd-and-automation", "ecc/github-ops", "gstack/ci-audit"] },
  { task: "the page loads really slowly on mobile, make it faster", want: ["performance-optimization", "gstack/benchmark", "ecc/react-performance"] },
  { task: "our sqlite queries got slow once the table passed a million rows", want: ["performance-optimization", "ecc/database-migrations", "ecc/latency-critical-systems"] },
  // planning
  { task: "I want to add offline mode to my notes app. help me think it through before we write any code", want: ["brainstorming", "addyosmani/idea-refine", "addyosmani/interview-me", "grill-me", "grilling", "office-hours", ...PLAN] },
  { task: "break this big feature into small steps we can do one at a time", want: [...PLAN, "to-tickets", "atomic-decomposition", "addyosmani/incremental-implementation", "principles/sequence-verifiable-units"] },
  { task: "write a spec for the booking feature from what we just discussed", want: ["to-spec", "gstack/spec", "addyosmani/spec-driven-development"] },
  { task: "ask me hard questions about this business idea until it holds up", want: ["grill-me", "grilling", "office-hours", "addyosmani/interview-me", "addyosmani/idea-refine"] },
  { task: "record why we chose postgres over mongo so we remember later", want: ["addyosmani/documentation-and-adrs", "ecc/architecture-decision-records"] },
  // design
  { task: "make the home screen look less generic and more premium", want: DESIGN },
  { task: "the buttons and spacing feel off, polish the interface", want: DESIGN },
  { task: "build a landing page for a small bakery", want: DESIGN },
  { task: "pick a color palette and fonts for our startup's website", want: [...DESIGN, "brand", "design-system", "gstack/design-consultation", "ecc/brand-discovery"] },
  { task: "can people using a screen reader use this form", want: ["accessibility-engineering", "ecc/accessibility", "ecc/frontend-a11y"] },
  { task: "add smooth animations when cards open and close", want: ["gstack/design-motion", "ecc/motion-patterns", "ecc/motion-foundations", "ecc/motion-advanced", ...DESIGN] },
  { task: "make an instagram banner for the book fair", want: ["ui-ux-pro-max/banner-design", "anthropics/canvas-design"] },
  { task: "rewrite the website text so it sounds human and not like ai", want: ["taste-copywriting", "pstack/unslop"] },
  // documents and study
  { task: "turn my notes into a word document with headings and a table of contents", want: ["docx"] },
  { task: "merge these three pdf files and add page numbers", want: ["pdf"] },
  { task: "make a slide deck for my defense next week", want: ["pptx", "slides", "ecc/frontend-slides", "agent-research/slide-generation"] },
  { task: "make a spreadsheet that tracks monthly expenses with totals and charts", want: ["anthropics/xlsx"] },
  { task: "find published studies about coral reef noise for my thesis", want: ["literature-search", "literature-review", "ecc/scientific-thinking-literature-review", "agent-research/related-work-writing", "ecc/scientific-db-openalex-database"] },
  { task: "write the related work section of my paper with proper citations", want: ["agent-research/related-work-writing", "agent-research/citation-management", "literature-review", "agent-research/paper-writing-section"] },
  { task: "is my thesis topic new enough or has somebody already done it", want: ["novelty-assessment", "literature-review", "literature-search"] },
  { task: "plot the measured temperatures against the predicted ones as a clean figure", want: ["agent-research/figure-generation", "agent-research/data-analysis"] },
  { task: "respond to the reviewers' comments on my manuscript", want: ["agent-research/rebuttal-writing", "agent-research/paper-revision"] },
  { task: "format these equations in latex", want: ["agent-research/latex-formatting", "agent-research/symbolic-equation", "agent-research/math-reasoning"] },
  { task: "explain how recursion works like I'm a beginner", want: ["teach", "pstack/teach", "ecc/code-tour", "pstack/bro"] },
  // research
  { task: "compare the best note taking apps this year and tell me which one to build on", want: [...RESEARCH, "ecc/market-research", "ecc/competitive-platform-analysis"] },
  { task: "look for open source projects that already do recipe scaling", want: ["github-research", "ecc/search-first"] },
  { task: "research our competitors and what they charge", want: ["ecc/market-research", "ecc/competitive-platform-analysis", ...RESEARCH] },
  // shipping, review, git
  { task: "check my changes before I merge them", want: [...REVIEW, "superpowers/requesting-code-review", "blast-radius", "build-check"] },
  { task: "open a pull request for this and get it merged", want: SHIP },
  { task: "clean up the code, there are functions nobody uses anymore", want: ["ponytail-audit", "addyosmani/code-simplification", "safe-refactor", "gstack/deslop-shared-libs", "gstack/complexity-killer", "ecc/orch-refine-code"] },
  { task: "what could this change break somewhere else", want: ["blast-radius", "change-impact"] },
  { task: "are you sure it really works? prove it before saying it's done", want: ["verification-before-completion", "principles/prove-it-works", "verify-and-stop", "ecc/verification-loop"] },
  { task: "write a good commit message for these edits", want: ["caveman-commit", "addyosmani/git-workflow-and-versioning", "ecc/conventional-commit-review", "ecc/git-workflow"] },
  { task: "do two branches at the same time without them touching each other's files", want: ["using-git-worktrees", "dispatching-parallel-agents"] },
  { task: "set up automatic tests and deploys whenever we push", want: ["addyosmani/ci-cd-and-automation", "ecc/deployment-patterns", "gstack/setup-deploy"] },
  // building
  { task: "my web service needs a rest endpoint that lists orders with pagination", want: ["api-design", "addyosmani/api-and-interface-design", "backend-patterns"] },
  { task: "store user passwords safely and lock accounts after bad attempts", want: ["security-review", "addyosmani/security-and-hardening"] },
  { task: "did we leak any api keys in the repository", want: ["security-review", "addyosmani/security-and-hardening", "ecc/security-scan", "ecc/opensource-pipeline", "ecc/security-bounty-hunter"] },
  { task: "add a column to the orders table without losing data", want: ["ecc/database-migrations"] },
  { task: "give claude a tool that can read our recipe box", want: ["mcp-builder", "ecc/mcp-server-patterns", "claude-api"] },
  { task: "call the anthropic api with prompt caching from typescript", want: ["claude-api", "ecc/prompt-caching-strategy"] },
  { task: "turn our release checklist into a skill the agent can reuse", want: ["skill-creator", "superpowers/writing-skills", "gstack/write-skill", "writing-for-agents"] },
  { task: "write tests first for the discount calculator", want: ["test-driven-development", "addyosmani/test-driven-development", "mstack/tdd", "ecc/tdd-workflow", "pstack/tdd"] },
  { task: "click through the signup flow in a browser and tell me what is broken", want: ["browse", "anthropics/webapp-testing", "ecc/browser-qa", "addyosmani/browser-testing-with-devtools", "ecc/e2e-testing"] },
  { task: "log what happens in production so we can tell when something goes wrong", want: ["observability-and-instrumentation", "canary"] },
  { task: "run several agents in parallel, each on its own part of the job", want: ["dispatching-parallel-agents", "subagent-driven-development", "pstack/swarm", "ecc/team-agent-orchestration", "cavecrew"] },
  { task: "write a handoff so the next session can continue where we stopped", want: ["handoff", "gstack/context-save"] },
  { task: "draw a diagram of how the services talk to each other", want: ["gstack/diagram", "agent-research/excalidraw-skill"] },
  // long, conversational requests: many ordinary words around one real need
  { task: "okay so I have been using the app on my phone the whole day and most of it is fine, but every time I go back from the settings page the list jumps to the top and I lose my place, also sometimes it shows the old data for a second. can you look into what is causing it and fix it properly this time", want: DEBUG },
  { task: "I am not a programmer so please explain simply. I want the website to look like a real company made it, right now it looks like a template with too much text and purple gradients everywhere, and on small screens the menu covers the logo", want: DESIGN },
  { task: "we have a lot of old documents in different folders and I do not remember what is in them, I want one place where I can search all of them and ask questions, what would be the best way to do that and what should we build first", want: ["brainstorming", ...PLAN, ...RESEARCH, "ecc/knowledge-ops", "office-hours", "addyosmani/idea-refine"] },
  // nothing to route
  { task: "yes please go ahead with the second one", want: [] },
  { task: "thanks, that looks much better now", want: [] },
  { task: "no wait, not that one, I meant the other file", want: [] },
  { task: "what did you change just now and why", want: [] },
  { task: "continue where you left off", want: [] },
  { task: "ok but do it later, I need to sleep first", want: [] },
];

export const HELD: Case[] = [
  { task: "the app freezes when I scroll to the bottom of the list", want: DEBUG },
  { task: "users say they get logged out for no reason, figure out what is going on", want: DEBUG },
  { task: "the build is failing with an error I don't understand", want: [...DEBUG, "build-check"] },
  { task: "cut the loading time of the dashboard in half", want: ["performance-optimization", "gstack/benchmark", "ecc/react-performance"] },
  { task: "I have an idea for an app for students, where do we start", want: ["brainstorming", "office-hours", "addyosmani/idea-refine", "addyosmani/interview-me", "grill-me", ...PLAN] },
  { task: "make a step by step plan for moving our data to the new system", want: [...PLAN, "deprecation-and-migration", "ecc/database-migrations"] },
  { task: "split the plan into tickets", want: ["to-tickets", "addyosmani/planning-and-task-breakdown"] },
  { task: "redesign the settings screen so it is easier to understand", want: DESIGN },
  { task: "create a dark theme with consistent colors across the whole app", want: [...DESIGN, "design-system", "ecc/design-system"] },
  { task: "check whether our color contrast is good enough for people with low vision", want: ["accessibility-engineering", "ecc/accessibility", "ecc/frontend-a11y"] },
  { task: "write our brand guidelines, tone of voice included", want: ["brand", "ecc/brand-voice", "ecc/brand-discovery", "anthropics/brand-guidelines"] },
  { task: "design a poster for a school event", want: ["anthropics/canvas-design", "ui-ux-pro-max/banner-design"] },
  { task: "fill out this application form that came as a pdf", want: ["pdf"] },
  { task: "make a powerpoint that sums up the project for the school board", want: ["pptx", "slides", "ecc/frontend-slides"] },
  { task: "read this csv and give me the average per month in a spreadsheet", want: ["anthropics/xlsx", "agent-research/data-analysis"] },
  { task: "summarize what is known about how bees find their way home, with sources", want: ["literature-review", "literature-search", "ecc/scientific-thinking-literature-review", ...RESEARCH] },
  { task: "help me design an experiment to test how light affects seedlings", want: ["experiment-design", "research-planning"] },
  { task: "check my references and fix the bibliography", want: ["agent-research/citation-management"] },
  { task: "teach me how databases work", want: ["teach", "pstack/teach"] },
  { task: "do deep research on drone delivery regulations and write a report", want: RESEARCH },
  { task: "find a library that does this so we don't write it ourselves", want: ["ecc/search-first", "github-research"] },
  { task: "review this pull request for mistakes", want: REVIEW },
  { task: "someone left comments on my pull request, deal with them", want: ["superpowers/receiving-code-review", ...REVIEW, "mstack/pr"] },
  { task: "simplify this function, it is way too complicated", want: ["addyosmani/code-simplification", "ponytail", "ponytail-audit", "safe-refactor", "principles/laziness-protocol", "gstack/complexity-killer"] },
  { task: "put the new version live and watch that nothing breaks", want: ["land-and-deploy", "canary", "gstack-ship", "ecc/canary-watch", "addyosmani/shipping-and-launch"] },
  { task: "make sure nobody can see other people's orders", want: ["security-review", "addyosmani/security-and-hardening"] },
  { task: "is this npm package safe to install", want: ["security-review", "mcp-dependency-review", "addyosmani/security-and-hardening", "ecc/security-scan"] },
  { task: "remove the old api now that everyone uses the new one", want: ["deprecation-and-migration", "principles/migrate-callers-then-delete-legacy-apis"] },
  { task: "connect our app to an mcp server we write ourselves", want: ["mcp-builder", "ecc/mcp-server-patterns"] },
  { task: "write unit tests for the date helpers", want: ["test-driven-development", "addyosmani/test-driven-development", "ecc/tdd-workflow", "mstack/tdd", "ecc/ai-regression-testing", "principles/test-behavior-not-implementation"] },
  { task: "take screenshots of every page and check the layout on a phone", want: ["browse", "ecc/browser-qa", "anthropics/webapp-testing", "addyosmani/browser-testing-with-devtools", "ecc/ui-demo", "ecc/e2e-testing"] },
  { task: "our code is a mess, how should we structure it", want: ["codebase-design", "improve-codebase-architecture", "ponytail-audit", "domain-modeling"] },
  { task: "document how this project works for new people", want: ["ecc/codebase-onboarding", "gstack/document-generate", "ecc/code-tour", "addyosmani/documentation-and-adrs", "doc-coauthoring", "pstack/technical-writing", "pstack/how"] },
  { task: "write a cold email to a museum about our audio guide", want: ["ecc/investor-outreach", "ecc/lead-intelligence", "ecc/marketing-campaign", "ecc/email-ops", "taste-copywriting", "ecc/brand-voice"] },
  { task: "so I opened the thing you made last night and it is mostly what I wanted, except when I type fast in the search box the results flicker and sometimes the wrong ones stay on the screen until I press enter again, please find the reason and repair it", want: DEBUG },
  { task: "hi, before anything else I just want you to know I am still learning, but my professor said our study needs a stronger basis so could you look for journal papers from the last five years on sleep and memory and tell me what they found and what is still missing", want: ["literature-review", "literature-search", "ecc/scientific-thinking-literature-review", "novelty-assessment", "survey-generation", ...RESEARCH] },
  { task: "that is right, keep going", want: [] },
  { task: "good morning, how is it going so far", want: [] },
  { task: "I don't like that, put it back the way it was", want: [] },
  { task: "is it done yet or are you still working on it", want: [] },
];

const GENERAL_FLOOR = new Set(["contrarian", "grug-brain-skill", "verification-before-completion", "teach"]);

/** How often a skill that fits is suggested for everyday requests, as the prompt hook does it, and found by route_task. */
export function score(cases: Case[]) {
  const real = cases.filter((c) => c.want.length);
  const suggested = (c: Case) => route(c.task, SUGGEST).map((s) => s.slug);
  const fits = (c: Case, slugs: string[]) => slugs.some((s) => c.want.includes(s));
  const smallTalkCases = cases.filter((c) => !c.want.length);
  return {
    total: real.length,
    first: real.filter((c) => fits(c, suggested(c).slice(0, 1))).length,
    suggested: real.filter((c) => fits(c, suggested(c))).length,
    routed: real.filter((c) => fits(c, route(c.task).map((s) => s.slug))).length,
    shown: real.reduce((n, c) => n + suggested(c).length, 0) / real.length,
    smallTalk: smallTalkCases.length,
    generalFloored: smallTalkCases.filter((c) => {
      const picks = suggested(c);
      return picks.length > 0 && picks.every((s) => GENERAL_FLOOR.has(s));
    }).length,
    zeroEmpty: cases.filter((c) => route(c.task).length > 0).length,
  };
}
