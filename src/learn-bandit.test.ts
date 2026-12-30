// Unit tests for per-job/model contextual bandit scorer in src/learn.ts.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BANDIT_EXPLORATION_EPSILON,
  BANDIT_HALF_LIFE_DAYS,
  BANDIT_MAX_GAIN,
  BANDIT_UCB_C,
  banditSummary,
  recordJobOutcome,
  scoreJobCandidate,
  selectJobRoute,
} from "./learn";
import { closeDb, db } from "./memory/db";

const root = mkdtempSync(join(tmpdir(), "astral-bandit-"));
const prevData = process.env.ASTRAL_DATA;
const prevLearning = process.env.ASTRAL_LEARNING;
const prevCortexHome = process.env.ASTRAL_CORTEX_HOME;
const prevCortexSkip = process.env.ASTRAL_CORTEX_SKIP_INGEST;
process.env.ASTRAL_CORTEX_HOME = join(root, "cortex-home");
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";

const DAY_MS = 86_400_000;
const T0 = Date.UTC(2026, 0, 1);

let seq = 0;
let dbPath = "";

beforeEach(() => {
  closeDb();
  delete process.env.ASTRAL_LEARNING;
  const dir = join(root, `run-${++seq}`);
  process.env.ASTRAL_DATA = dir;
  dbPath = join(dir, "bandit.db");
});

afterAll(() => {
  closeDb();
  if (prevData === undefined) delete process.env.ASTRAL_DATA;
  else process.env.ASTRAL_DATA = prevData;
  if (prevLearning === undefined) delete process.env.ASTRAL_LEARNING;
  else process.env.ASTRAL_LEARNING = prevLearning;
  if (prevCortexHome === undefined) delete process.env.ASTRAL_CORTEX_HOME;
  else process.env.ASTRAL_CORTEX_HOME = prevCortexHome;
  if (prevCortexSkip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST;
  else process.env.ASTRAL_CORTEX_SKIP_INGEST = prevCortexSkip;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("constants match bounded self-healing defaults", () => {
  expect(BANDIT_MAX_GAIN).toBe(0.20);
  expect(BANDIT_HALF_LIFE_DAYS).toBeGreaterThanOrEqual(7);
  expect(BANDIT_HALF_LIFE_DAYS).toBeLessThanOrEqual(14);
  expect(BANDIT_EXPLORATION_EPSILON).toBe(0.08);
  expect(BANDIT_UCB_C).toBe(0.15);
});

test("20 and 100 consecutive failures clamp strictly at -0.20 and never zero or hard-ban a route", () => {
  for (let i = 0; i < 20; i++) {
    expect(
      recordJobOutcome(
        { jobType: "classify", modelId: "gliclass", languageBucket: "en", domain: "ops", success: false, latencyMs: 500, now: T0 + i * 1000 },
        dbPath,
      ),
    ).toBe(true);
  }
  const after20 = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "en",
      domain: "ops",
      candidates: [
        { modelId: "gliclass", baseScore: 0.1 },
        { modelId: "deberta", baseScore: 0.5 },
      ],
      now: T0 + 20_000,
      rng: () => 0.99,
    },
    dbPath,
  );
  const bad = after20.scores.find((s) => s.modelId === "gliclass")!;
  expect(bad.pulls).toBe(20);
  expect(bad.boundedGain).toBeCloseTo(-0.20, 5);
  expect(bad.boundedGain).toBeGreaterThanOrEqual(-BANDIT_MAX_GAIN);
  expect(bad.totalScore).toBeGreaterThan(0);
  expect(bad.ucbBonus).toBeGreaterThan(0);

  // Even 100 consecutive failures never breach -0.20
  const pure100 = scoreJobCandidate(
    { pulls: 100, successes: 0, failures: 100, latencyEmaMs: 9000, lastUpdatedMs: T0 },
    120,
    T0,
  );
  expect(pure100.boundedGain).toBe(-0.20);

  // 100 consecutive successes clamp strictly at +0.20
  const good100 = scoreJobCandidate(
    { pulls: 100, successes: 100, failures: 0, latencyEmaMs: 120, lastUpdatedMs: T0 },
    120,
    T0,
  );
  expect(good100.boundedGain).toBe(0.20);
});

test("exponential half-life decay smoothly heals -0.20 toward 0.0 over 10, 20, 30 days", () => {
  const arm = { pulls: 20, successes: 0, failures: 20, latencyEmaMs: 400, lastUpdatedMs: T0 };
  const d0 = scoreJobCandidate(arm, 40, T0, { halfLifeDays: 10 }).boundedGain;
  const d10 = scoreJobCandidate(arm, 40, T0 + 10 * DAY_MS, { halfLifeDays: 10 }).boundedGain;
  const d20 = scoreJobCandidate(arm, 40, T0 + 20 * DAY_MS, { halfLifeDays: 10 }).boundedGain;
  const d30 = scoreJobCandidate(arm, 40, T0 + 30 * DAY_MS, { halfLifeDays: 10 }).boundedGain;

  expect(d0).toBeCloseTo(-0.20, 5);
  expect(d10).toBeCloseTo(-0.10, 4);
  expect(d20).toBeCloseTo(-0.05, 4);
  expect(d30).toBeCloseTo(-0.025, 4);
  expect(d10).toBeGreaterThan(d0);
  expect(d20).toBeGreaterThan(d10);
  expect(d30).toBeGreaterThan(d20);
  expect(d30).toBeLessThan(0);

  // halfLifeDays clamps to [7, 14]
  const lowClamp = scoreJobCandidate(arm, 40, T0 + 7 * DAY_MS, { halfLifeDays: 1 }).boundedGain;
  expect(lowClamp).toBeCloseTo(-0.10, 4);
  const highClamp = scoreJobCandidate(arm, 40, T0 + 14 * DAY_MS, { halfLifeDays: 90 }).boundedGain;
  expect(highClamp).toBeCloseTo(-0.10, 4);
});

test("UCB1 + epsilon-greedy exploration re-probes dampened models and recovers when successes resume", () => {
  for (let i = 0; i < 20; i++) {
    recordJobOutcome(
      { jobType: "classify", modelId: "gliclass", languageBucket: "en", domain: "code", success: false, latencyMs: 1000, now: T0 + i * 1000 },
      dbPath,
    );
    recordJobOutcome(
      { jobType: "classify", modelId: "deberta", languageBucket: "en", domain: "code", success: true, latencyMs: 200, now: T0 + i * 1000 },
      dbPath,
    );
  }
  // Verify EMA latency update with alpha = 0.25
  recordJobOutcome(
    { jobType: "classify", modelId: "deberta", languageBucket: "en", domain: "code", success: true, latencyMs: 600, now: T0 + 21_000 },
    dbPath,
  );
  const afterEma = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "en",
      domain: "code",
      candidates: [
        { modelId: "gliclass", baseScore: 0.7 },
        { modelId: "deberta", baseScore: 0.7 },
      ],
      now: T0 + 22_000,
      rng: () => 0.99,
    },
    dbPath,
  );
  expect(afterEma.scores.find((s) => s.modelId === "deberta")!.latencyEmaMs).toBeCloseTo(300, 4);

  // Deterministic RNG sweep over 100 steps with epsilon = 0.08 probes dampened gliclass ~8 times.
  let idx = 0;
  const rolls = Array.from({ length: 100 }, (_, i) => (i + 0.5) / 100);
  let probed = 0;
  let lastExplored = false;
  for (let step = 0; step < 100; step++) {
    const pick = selectJobRoute(
      {
        jobType: "classify",
        languageBucket: "en",
        domain: "code",
        candidates: [
          { modelId: "gliclass", baseScore: 0.7 },
          { modelId: "deberta", baseScore: 0.7 },
        ],
        now: T0 + 22_000,
        epsilon: 0.08,
        rng: () => rolls[idx++]!,
      },
      dbPath,
    );
    if (pick.explored) {
      lastExplored = true;
      if (pick.selected === "gliclass") probed++;
    }
  }
  expect(lastExplored).toBe(true);
  expect(probed).toBe(8);

  // Verify UCB1 bonus is larger for an under-sampled candidate than a heavily pulled one.
  const under = scoreJobCandidate({ pulls: 2, successes: 1, failures: 1, latencyEmaMs: 200, lastUpdatedMs: T0 }, 100, T0);
  const over = scoreJobCandidate({ pulls: 80, successes: 40, failures: 40, latencyEmaMs: 200, lastUpdatedMs: T0 }, 100, T0);
  expect(under.ucbBonus).toBeGreaterThan(over.ucbBonus);

  // Successes resume after outage -> boundedGain recovers cleanly back above 0.
  for (let i = 0; i < 15; i++) {
    recordJobOutcome(
      { jobType: "classify", modelId: "gliclass", languageBucket: "en", domain: "code", success: true, latencyMs: 250, now: T0 + 15 * DAY_MS + i * 1000 },
      dbPath,
    );
  }
  const recovered = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "en",
      domain: "code",
      candidates: [
        { modelId: "gliclass", baseScore: 0.7 },
        { modelId: "deberta", baseScore: 0.7 },
      ],
      now: T0 + 15 * DAY_MS + 16_000,
      rng: () => 0.99,
    },
    dbPath,
  );
  expect(recovered.scores.find((s) => s.modelId === "gliclass")!.boundedGain).toBeGreaterThan(0);
});

test("language bucket (en vs tl-mixed) and domain isolation prevent cross-poisoning", () => {
  for (let i = 0; i < 20; i++) {
    recordJobOutcome(
      { jobType: "classify", modelId: "gliclass", languageBucket: "tl-mixed", domain: "support", success: false, latencyMs: 800, now: T0 + i * 1000 },
      dbPath,
    );
  }

  const tl = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "tl-mixed",
      domain: "support",
      candidates: [
        { modelId: "gliclass", baseScore: 0.8 },
        { modelId: "fallback", baseScore: 0.8 },
      ],
      now: T0 + 25_000,
      rng: () => 0.99,
    },
    dbPath,
  );
  expect(tl.scores.find((s) => s.modelId === "gliclass")!.boundedGain).toBeCloseTo(-0.20, 5);
  expect(tl.selected).toBe("fallback");

  // Same model, same jobType, same domain, different languageBucket ("en") is completely unaffected.
  const en = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "en",
      domain: "support",
      candidates: [
        { modelId: "gliclass", baseScore: 0.8 },
        { modelId: "fallback", baseScore: 0.8 },
      ],
      now: T0 + 25_000,
      rng: () => 0.99,
    },
    dbPath,
  );
  expect(en.scores.find((s) => s.modelId === "gliclass")!.pulls).toBe(0);
  expect(en.scores.find((s) => s.modelId === "gliclass")!.boundedGain).toBe(0);

  // Same model, same languageBucket ("tl-mixed"), different domain ("billing") is unaffected.
  const otherDomain = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "tl-mixed",
      domain: "billing",
      candidates: [
        { modelId: "gliclass", baseScore: 0.8 },
        { modelId: "fallback", baseScore: 0.8 },
      ],
      now: T0 + 25_000,
      rng: () => 0.99,
    },
    dbPath,
  );
  expect(otherDomain.scores.find((s) => s.modelId === "gliclass")!.pulls).toBe(0);
  expect(otherDomain.scores.find((s) => s.modelId === "gliclass")!.boundedGain).toBe(0);
});

test("ASTRAL_LEARNING=off kill switch disables writes and exploration", () => {
  process.env.ASTRAL_LEARNING = "off";
  expect(
    recordJobOutcome(
      { jobType: "classify", modelId: "gliclass", languageBucket: "en", domain: "ops", success: false, latencyMs: 500, now: T0 },
      dbPath,
    ),
  ).toBe(false);

  const pick = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "en",
      domain: "ops",
      candidates: [
        { modelId: "low", baseScore: 0.2 },
        { modelId: "high", baseScore: 0.9 },
      ],
      now: T0,
      rng: () => 0.0,
      epsilon: 1.0,
    },
    dbPath,
  );
  expect(pick.explored).toBe(false);
  expect(pick.selected).toBe("high");
  expect(pick.scores.every((s) => s.boundedGain === 0 && s.ucbBonus === 0 && s.pulls === 0)).toBe(true);
});

test("job_bandit lives in memory.db alongside events/outcomes and banditSummary stays under 500 bytes", () => {
  const table = db().query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_bandit'").get() as { name: string } | null;
  expect(table?.name).toBe("job_bandit");

  for (let i = 0; i < 20; i++) {
    recordJobOutcome({ jobType: "classify", modelId: "bad", languageBucket: "en", domain: "d", success: false, latencyMs: 300, now: T0 + i * 1000 });
    recordJobOutcome({ jobType: "classify", modelId: "good", languageBucket: "en", domain: "d", success: true, latencyMs: 100, now: T0 + i * 1000 });
  }
  selectJobRoute({
    jobType: "classify",
    languageBucket: "en",
    domain: "d",
    candidates: [{ modelId: "good", baseScore: 0.8 }, { modelId: "bad", baseScore: 0.8 }],
    now: T0 + 25_000,
    rng: () => 0.01,
  });

  const summary = banditSummary(T0 + 25_000);
  const serialized = JSON.stringify(summary);
  expect(Buffer.byteLength(serialized, "utf8")).toBeLessThan(500);
  expect(summary.arms).toBe(2);
  expect(summary.explored).toBeGreaterThanOrEqual(1);
  expect(summary.clamped).toBe(2);
  expect(summary.minGain).toBe(-0.20);
  expect(summary.maxGain).toBe(0.20);
  expect(summary.bounds).toEqual([-0.20, 0.20]);
});

test("non-finite timestamps (NaN) never produce NaN in scoreJobCandidate, recordJobOutcome, selectJobRoute, or banditSummary", () => {
  const arm = { pulls: 5, successes: 3, failures: 2, latencyEmaMs: 300, lastUpdatedMs: T0 };
  const scoredNanNow = scoreJobCandidate(arm, 5, NaN);
  expect(Number.isFinite(scoredNanNow.boundedGain)).toBe(true);
  expect(Number.isFinite(scoredNanNow.decay)).toBe(true);
  expect(Number.isFinite(scoredNanNow.ucbBonus)).toBe(true);

  const scoredNanArm = scoreJobCandidate({ ...arm, lastUpdatedMs: NaN }, 5, T0);
  expect(Number.isFinite(scoredNanArm.boundedGain)).toBe(true);
  expect(Number.isFinite(scoredNanArm.decay)).toBe(true);
  expect(scoredNanArm.decay).toBe(1);

  expect(
    recordJobOutcome(
      { jobType: "classify", modelId: "gliclass", languageBucket: "en", domain: "ops", success: true, latencyMs: 250, now: NaN },
      dbPath,
    ),
  ).toBe(true);

  const route = selectJobRoute(
    {
      jobType: "classify",
      languageBucket: "en",
      domain: "ops",
      candidates: [
        { modelId: "gliclass", baseScore: 0.7 },
        { modelId: "deberta", baseScore: 0.6 },
      ],
      now: NaN,
      rng: () => 0.99,
    },
    dbPath,
  );
  for (const s of route.scores) {
    expect(Number.isFinite(s.boundedGain)).toBe(true);
    expect(Number.isFinite(s.ucbBonus)).toBe(true);
    expect(Number.isFinite(s.totalScore)).toBe(true);
  }

  const summary = banditSummary(NaN, dbPath);
  expect(Number.isFinite(summary.minGain)).toBe(true);
  expect(Number.isFinite(summary.maxGain)).toBe(true);
});
