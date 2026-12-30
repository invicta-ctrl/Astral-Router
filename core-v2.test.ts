import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const __cortexDir = mkdtempSync(join(tmpdir(), "router-corev2-test-cortex-"));
const __prevCortex = { home: process.env.ASTRAL_CORTEX_HOME, skip: process.env.ASTRAL_CORTEX_SKIP_INGEST };
process.env.ASTRAL_CORTEX_HOME = __cortexDir;
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
afterAll(() => {
  if (__prevCortex.home === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = __prevCortex.home;
  if (__prevCortex.skip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = __prevCortex.skip;
  rmSync(__cortexDir, { recursive: true, force: true });
});

import { createServer } from "./server";
import { agentInbox, agentPost, agentReply, countBusUnread } from "./src/bus";
import { adjustments, learnCacheStats, recordOutcome, recordRead, recordRoute, resetLearnCache } from "./src/learn";
import { closeDb } from "./src/memory/db";
import { convertUnit, evaluateExpression, verifyMath } from "./src/math/verifyMath";
import { readManifest } from "./src/proxy/register";
import { routeText } from "./src/router";

test("verify_math: order of operations, trig/logs, constants, multi-step formulas, tolerance & unit conversions", () => {
  expect(evaluateExpression("2 + 3 * 4 ^ 2")).toBe(50);
  expect(evaluateExpression("(2 + 3) * 4")).toBe(20);
  expect(evaluateExpression("sin(rad(30))")).toBeCloseTo(0.5, 10);
  expect(evaluateExpression("deg(pi / 2)")).toBeCloseTo(90, 10);
  expect(evaluateExpression("log10(1000) + ln(e ^ 2)")).toBeCloseTo(5, 10);
  expect(evaluateExpression("sqrt(16) + abs(-3) + g")).toBeCloseTo(16.80665, 5);

  // Multi-step structural beam bending stress check: M = w*L^2/8, S = b*h^2/6, sigma = M/S
  const beam = verifyMath({
    variables: { w: 12, L: 6, b: 0.3, h: 0.5 },
    steps: [
      { label: "M", expr: "w * L^2 / 8", claimed: 54 },
      { label: "S", expr: "b * h^2 / 6", claimed: 0.0125 },
      { label: "sigma_kPa", expr: "M / S", claimed: 4320 },
    ],
    expected: 4320,
    tolerance: 1e-6,
  });
  expect(beam.ok).toBe(true);
  expect(beam.computed).toBeCloseTo(4320, 6);
  expect(beam.step_results?.every((s) => s.ok)).toBe(true);

  // Failing tolerance check
  const wrong = verifyMath({ expression: "10 / 4", expected: 2.6, tolerance: 0.01 });
  expect(wrong.ok).toBe(false);
  expect(wrong.abs_error).toBeCloseTo(0.1, 6);

  // SI & US engineering unit conversions
  expect(convertUnit({ value: 25.4, from: "mm", to: "in" }).converted).toBeCloseTo(1, 6);
  expect(convertUnit({ value: 100, from: "kN", to: "kip" }).converted).toBeCloseTo(22.480894, 4);
  expect(convertUnit({ value: 30, from: "MPa", to: "psi" }).converted).toBeCloseTo(4351.132, 2);
  expect(convertUnit({ value: 1, from: "hr", to: "s" }).converted).toBe(3600);
  expect(convertUnit({ value: 180, from: "deg", to: "rad" }).converted).toBeCloseTo(Math.PI, 8);
  expect(convertUnit({ value: 10, from: "m", to: "kN" }).ok).toBe(false); // dimensional mismatch
});

test("verify_math: rejects code injection, unsafe identifiers, unknown functions & division by zero", () => {
  for (const bad of [
    "process.exit(1)",
    "eval('1+1')",
    "Function('return 1')()",
    "1; 2",
    "__proto__",
    "1 / 0",
    "unknownFn(5)",
    "2 + (3 * 4",
  ]) {
    const res = verifyMath({ expression: bad });
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  }
});

test("router domain auto-routing attaches verify_math on equation/unit prompts", () => {
  const out = routeText("verify structural beam stress equation in MPa and convert kN to kip");
  expect(out).toContain("Built-in tool (verify_math)");
});

test("Inter-Agent Bus: agent_post, agent_inbox (<=2KB, secret scrubbing), agent_reply & countBusUnread", () => {
  const dir = mkdtempSync(join(tmpdir(), "astral-bus-test-"));
  const dbPath = join(dir, "bus.sqlite");
  try {
    const posted = agentPost({
      from: "claude-1",
      to: "any",
      project_slug: "astral",
      intent: "review_diff",
      payload: { note: "Check token sk-proj-1234567890abcdef1234567890 please" },
    }, dbPath);
    expect(posted.ok).toBe(true);
    expect(countBusUnread("astral", dbPath)).toBe(1);

    const inbox = agentInbox({ agent_id: "agy", project_slug: "astral" }, dbPath);
    expect(inbox.count).toBe(1);
    const serialized = JSON.stringify(inbox);
    expect(Buffer.byteLength(serialized, "utf8")).toBeLessThanOrEqual(2200);
    expect(serialized).not.toContain("sk-proj-1234567890");
    expect(serialized).toContain("[REDACTED]");

    const rep = agentReply({
      message_id: posted.message_id,
      from: "agy",
      status: "closed",
      result: { verdict: "approved" },
    }, dbPath);
    expect(rep.ok).toBe(true);
    expect(countBusUnread("astral", dbPath)).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readManifest caches by mtime and reloads immediately when file changes", () => {
  const dir = mkdtempSync(join(tmpdir(), "astral-manifest-cache-"));
  const file = join(dir, "manifest.json");
  try {
    writeFileSync(file, JSON.stringify({ s1: { server: "s1", version: "1", tools: [] } }), "utf8");
    const m1 = readManifest(file);
    const m2 = readManifest(file);
    expect(m2).toBe(m1); // exact same object reference from mtime cache

    writeFileSync(file, JSON.stringify({ s1: { server: "s1", version: "2", tools: [{ name: "t1", description: "d", inputSchema: {} }] } }), "utf8");
    const m3 = readManifest(file);
    expect(m3).not.toBe(m1);
    expect(m3.s1?.version).toBe("2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("learn.ts incremental cache hits & outcome-weighted feedback", () => {
  const dir = mkdtempSync(join(tmpdir(), "astral-learn-v2-"));
  const prev = process.env.ASTRAL_DATA;
  closeDb();
  process.env.ASTRAL_DATA = dir;
  resetLearnCache();
  try {
    const proj = { slug: "demo", stack: ["typescript"] };
    const now = Date.now();
    recordRoute(["sqlite", "cache", "wal"], proj, ["systematic-debugging"], "tool", now - 7_200_000);
    recordRead("systematic-debugging", proj, ["sqlite", "cache", "wal"], now - 7_190_000);
    recordRead("systematic-debugging", proj, ["sqlite", "cache", "wal"], now - 10_000);
    recordOutcome("systematic-debugging", proj, true, "tool", now - 1_000);
    recordOutcome("bad-skill", proj, false, "tool", now - 1_000);
    recordOutcome("bad-skill", proj, false, "tool", now - 500);

    const a1 = adjustments(["sqlite", "cache", "wal"], proj, now);
    const st1 = learnCacheStats();
    const a2 = adjustments(["sqlite", "cache", "wal"], proj, now);
    const st2 = learnCacheStats();
    expect(st2.hits).toBeGreaterThan(st1.hits);
    expect((a1.get("systematic-debugging")?.strength ?? 0)).toBeGreaterThan(0);
    expect((a2.get("bad-skill")?.strength ?? 0)).toBeLessThan(0);
  } finally {
    closeDb();
    if (prev === undefined) delete process.env.ASTRAL_DATA;
    else process.env.ASTRAL_DATA = prev;
    resetLearnCache();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE=1 unlocks proxy/memory/bus/verify_math on remote server", () => {
  const prev = process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE;
  try {
    delete process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE;
    const locked = createServer({ local: false, client: "remote-a" }) as any;
    const lockedTools = Object.keys(locked._registeredTools ?? {});
    expect(lockedTools).toContain("verify_math");
    expect(lockedTools).not.toContain("call_bundled_tool");
    expect(lockedTools).not.toContain("agent_post");

    process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE = "1";
    const unlocked = createServer({ local: false, client: "remote-a" }) as any;
    const unlockedTools = Object.keys(unlocked._registeredTools ?? {});
    expect(unlockedTools).toContain("verify_math");
    expect(unlockedTools).toContain("call_bundled_tool");
    expect(unlockedTools).toContain("memory_checkpoint");
    expect(unlockedTools).toContain("artifact_register");
    expect(unlockedTools).toContain("agent_post");
    expect(unlockedTools).toContain("agent_inbox");
    expect(unlockedTools).toContain("agent_reply");
  } finally {
    if (prev === undefined) delete process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE;
    else process.env.ASTRAL_ROUTER_ALLOW_AUTHED_REMOTE = prev;
  }
});
