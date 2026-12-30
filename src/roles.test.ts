import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const __cortexDir = mkdtempSync(join(tmpdir(), "router-roles-test-cortex-"));
const __prevCortex = { home: process.env.ASTRAL_CORTEX_HOME, skip: process.env.ASTRAL_CORTEX_SKIP_INGEST };
process.env.ASTRAL_CORTEX_HOME = __cortexDir;
process.env.ASTRAL_CORTEX_SKIP_INGEST = "1";
afterAll(() => {
  if (__prevCortex.home === undefined) delete process.env.ASTRAL_CORTEX_HOME; else process.env.ASTRAL_CORTEX_HOME = __prevCortex.home;
  if (__prevCortex.skip === undefined) delete process.env.ASTRAL_CORTEX_SKIP_INGEST; else process.env.ASTRAL_CORTEX_SKIP_INGEST = __prevCortex.skip;
  rmSync(__cortexDir, { recursive: true, force: true });
});
import {
  COGNITIVE_ROLES,
  loadModelRoles,
  loadRoleBenchmarks,
  resolveRoleWaterfall,
  WATERFALL_TIERS,
} from "./roles";

test("all 8 cognitive roles load cleanly from _astral/router/model-roles.json and role-benchmarks.json", () => {
  const root = mkdtempSync(join(tmpdir(), "astral-roles-"));
  const routerDir = join(root, "_astral", "router");
  mkdirSync(routerDir, { recursive: true });

  const rolesPayload = {
    schema_version: "1.0.0",
    waterfall_order: [...WATERFALL_TIERS],
    tiers: {
      tier0_deterministic: { label: "Tier 0 Deterministic", requires_network: false },
      tier1_local_gpu: { label: "Tier 1 Local GPU", requires_network: false },
      tier2_edge_deep: { label: "Tier 2 Edge/Deep", requires_network: true },
      tier3_frontier: { label: "Tier 3 Frontier", requires_network: true },
    },
    roles: Object.fromEntries(
      COGNITIVE_ROLES.map((r) => [
        r,
        {
          description: `Role ${r}`,
          primary_tier: r === "finding_directions" ? "tier2_edge_deep" : r === "writing_notes" ? "tier1_local_gpu" : "tier0_deterministic",
          waterfall: [...WATERFALL_TIERS],
          max_latency_ms: 200,
          zero_ai_capable: true,
        },
      ]),
    ),
  };

  const benchPayload = {
    schema_version: "1.0.0",
    benchmarks: Object.fromEntries(
      COGNITIVE_ROLES.map((r) => [
        r,
        {
          tier0_deterministic: { p50_ms: 5, p95_ms: 20, quality_score: 0.9, offline: true },
          tier1_local_gpu: { p50_ms: 500, p95_ms: 1100, quality_score: 0.92, offline: true },
          tier2_edge_deep: { p50_ms: 1200, p95_ms: 2400, quality_score: 0.95, offline: false },
          tier3_frontier: { p50_ms: 2000, p95_ms: 4000, quality_score: 0.98, offline: false },
        },
      ]),
    ),
  };

  writeFileSync(join(routerDir, "model-roles.json"), JSON.stringify(rolesPayload, null, 2), "utf8");
  writeFileSync(join(routerDir, "role-benchmarks.json"), JSON.stringify(benchPayload, null, 2), "utf8");

  try {
    const loadedRoles = loadModelRoles(root);
    const loadedBench = loadRoleBenchmarks(root);
    expect(loadedRoles.source_path).toContain("model-roles.json");
    expect(loadedBench.source_path).toContain("role-benchmarks.json");
    expect(Object.keys(loadedRoles.config.roles).sort()).toEqual([...COGNITIVE_ROLES].sort());

    // Zero-AI mode (ASTRAL_ROUTER_MODE=off) always resolves every role to tier0_deterministic
    for (const role of COGNITIVE_ROLES) {
      const res = resolveRoleWaterfall(role, { routerMode: "off", localGpuAvailable: true, edgeAvailable: true, frontierAvailable: true }, root);
      expect(res.selected_tier).toBe("tier0_deterministic");
      expect(res.benchmark?.offline).toBe(true);
    }

    // Automatic 4-tier waterfall fallback: finding_directions prefers tier2_edge_deep -> falls back to tier1_local_gpu -> tier0_deterministic
    const edgeUp = resolveRoleWaterfall("finding_directions", { routerMode: "auto", edgeAvailable: true }, root);
    expect(edgeUp.selected_tier).toBe("tier2_edge_deep");
    expect(edgeUp.fell_back).toBe(false);

    const edgeDownLocalUp = resolveRoleWaterfall("finding_directions", { routerMode: "auto", edgeAvailable: false, localGpuAvailable: true }, root);
    expect(edgeDownLocalUp.selected_tier).toBe("tier1_local_gpu");
    expect(edgeDownLocalUp.fell_back).toBe(true);

    const allRemoteDown = resolveRoleWaterfall("finding_directions", { routerMode: "auto", edgeAvailable: false, localGpuAvailable: false, frontierAvailable: false }, root);
    expect(allRemoteDown.selected_tier).toBe("tier0_deterministic");
    expect(allRemoteDown.fell_back).toBe(true);

    // Upward fallback: when primary tier2_edge_deep and tier1_local_gpu are down, tier3_frontier is reachable
    const upward = resolveRoleWaterfall("finding_directions", { routerMode: "auto", edgeAvailable: false, localGpuAvailable: false, frontierAvailable: true }, root);
    expect(upward.selected_tier).toBe("tier3_frontier");
    expect(upward.fell_back).toBe(true);
    expect(upward.attempted_waterfall).toEqual(["tier2_edge_deep", "tier1_local_gpu", "tier3_frontier"]);

    // Local mode MUST NOT attempt network-only tiers (tier2_edge_deep, tier3_frontier)
    const localOnly = resolveRoleWaterfall("finding_directions", { routerMode: "local", localGpuAvailable: false, edgeAvailable: true, frontierAvailable: true }, root);
    expect(localOnly.selected_tier).toBe("tier0_deterministic");
    expect(localOnly.attempted_waterfall).toEqual(["tier1_local_gpu", "tier0_deterministic"]);
    expect(localOnly.attempted_waterfall).not.toContain("tier2_edge_deep");
    expect(localOnly.attempted_waterfall).not.toContain("tier3_frontier");

    // Respect custom def.waterfall order (prefer tier3_frontier before tier1_local_gpu)
    rolesPayload.roles.finding_directions!.waterfall = ["tier2_edge_deep", "tier3_frontier", "tier1_local_gpu", "tier0_deterministic"];
    writeFileSync(join(routerDir, "model-roles.json"), JSON.stringify(rolesPayload, null, 2), "utf8");
    const customOrder = resolveRoleWaterfall("finding_directions", { routerMode: "auto", edgeAvailable: false, localGpuAvailable: true, frontierAvailable: true }, root);
    expect(customOrder.selected_tier).toBe("tier3_frontier");
    expect(customOrder.attempted_waterfall).toEqual(["tier2_edge_deep", "tier3_frontier"]);

    // Malformed unknown primary_tier and invalid JSON never crash or produce negative slices
    (rolesPayload.roles.finding_directions as { primary_tier: string; waterfall: string[] }).primary_tier = "tier99_bogus";
    (rolesPayload.roles.finding_directions as { waterfall: string[] }).waterfall = ["tier_bad", "tier1_local_gpu", "tier0_deterministic"];
    writeFileSync(join(routerDir, "model-roles.json"), JSON.stringify(rolesPayload, null, 2), "utf8");
    const badTier = resolveRoleWaterfall("finding_directions", { routerMode: "auto", localGpuAvailable: true }, root);
    expect(badTier.selected_tier).toBe("tier1_local_gpu");
    expect(badTier.fell_back).toBe(false);

    writeFileSync(join(routerDir, "model-roles.json"), "{broken json", "utf8");
    const broken = loadModelRoles(root);
    expect(broken.source_path).toBeNull();
    expect(resolveRoleWaterfall("tagging", { routerMode: "auto" }, root).selected_tier).toBe("tier0_deterministic");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
