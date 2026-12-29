import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const COGNITIVE_ROLES = [
  "tagging",
  "writing_notes",
  "filing_folders",
  "folder_pages",
  "cross_linking",
  "resume_check",
  "answering",
  "finding_directions",
] as const;

export type CognitiveRole = (typeof COGNITIVE_ROLES)[number];

export const WATERFALL_TIERS = [
  "tier0_deterministic",
  "tier1_local_gpu",
  "tier2_edge_deep",
  "tier3_frontier",
] as const;

export type WaterfallTier = (typeof WATERFALL_TIERS)[number];

export interface RoleDefinition {
  description: string;
  primary_tier: WaterfallTier;
  waterfall: WaterfallTier[];
  max_latency_ms: number;
  zero_ai_capable: boolean;
}

export interface ModelRolesConfig {
  schema_version: string;
  updated_at?: string;
  waterfall_order: WaterfallTier[];
  tiers: Record<WaterfallTier, {
    label: string;
    requires_network: boolean;
    cost_per_1k_tokens?: number;
    default_model?: string;
    endpoint_env?: string;
    engines?: string[];
  }>;
  roles: Record<CognitiveRole, RoleDefinition>;
}

export interface TierBenchmark {
  p50_ms: number;
  p95_ms: number;
  quality_score: number;
  offline: boolean;
}

export interface RoleBenchmarksConfig {
  schema_version: string;
  updated_at?: string;
  benchmarks: Record<CognitiveRole, Record<WaterfallTier, TierBenchmark>>;
}

const BUILTIN_DEFAULT_ROLES: ModelRolesConfig = {
  schema_version: "1.0.0",
  waterfall_order: [...WATERFALL_TIERS],
  tiers: {
    tier0_deterministic: {
      label: "Tier 0 Deterministic",
      requires_network: false,
      cost_per_1k_tokens: 0,
      engines: ["tfidf", "louvain", "jaccard", "hebbian-plasticity", "fts5-bm25", "slot-hash"],
    },
    tier1_local_gpu: {
      label: "Tier 1 Local GPU",
      requires_network: false,
      cost_per_1k_tokens: 0,
      default_model: "qwen2.5:7b-instruct",
      endpoint_env: "ASTRAL_LOCAL_LLM_URL",
    },
    tier2_edge_deep: {
      label: "Tier 2 Edge/Deep",
      requires_network: true,
      default_model: "workers-ai/llama-3.3-70b-instruct",
      endpoint_env: "ASTRAL_EDGE_LLM_URL",
    },
    tier3_frontier: {
      label: "Tier 3 Frontier",
      requires_network: true,
      default_model: "frontier-mcp-sync",
      endpoint_env: "ASTRAL_FRONTIER_LLM_URL",
    },
  },
  roles: {
    tagging: {
      description: "Extract top-k weighted tags with authorship boost.",
      primary_tier: "tier0_deterministic",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 50,
      zero_ai_capable: true,
    },
    writing_notes: {
      description: "Draft structured, citation-verified notes or AI-brain lessons.",
      primary_tier: "tier1_local_gpu",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 3000,
      zero_ai_capable: true,
    },
    filing_folders: {
      description: "Cluster notes into virtual Louvain topics without moving physical files.",
      primary_tier: "tier0_deterministic",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 200,
      zero_ai_capable: true,
    },
    folder_pages: {
      description: "Render or propose cited Living-*.md Folio summaries.",
      primary_tier: "tier0_deterministic",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 250,
      zero_ai_capable: true,
    },
    cross_linking: {
      description: "Discover bounded Hebbian + Jaccard synapses between Engrams.",
      primary_tier: "tier0_deterministic",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 150,
      zero_ai_capable: true,
    },
    resume_check: {
      description: "Generate compact delta briefs on session resume.",
      primary_tier: "tier0_deterministic",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 100,
      zero_ai_capable: true,
    },
    answering: {
      description: "Answer questions grounded in dual human/AI FTS5 BM25 search.",
      primary_tier: "tier0_deterministic",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 200,
      zero_ai_capable: true,
    },
    finding_directions: {
      description: "Identify next priorities, orphan clusters, and stale Folios.",
      primary_tier: "tier2_edge_deep",
      waterfall: [...WATERFALL_TIERS],
      max_latency_ms: 4000,
      zero_ai_capable: true,
    },
  },
};

export function resolveVaultRouterDir(vaultDir?: string): string | null {
  const candidate = vaultDir ?? process.env.ASTRAL_CORTEX_VAULT ?? process.env.ASTRAL_VAULT_DIR;
  if (candidate) {
    const dir = join(resolve(candidate), "_astral", "router");
    if (existsSync(dir)) return dir;
  }
  return null;
}

export function loadModelRoles(vaultDir?: string): { config: ModelRolesConfig; source_path: string | null } {
  const dir = resolveVaultRouterDir(vaultDir);
  if (dir) {
    const file = join(dir, "model-roles.json");
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as ModelRolesConfig;
      return { config: parsed, source_path: file };
    }
  }
  return { config: BUILTIN_DEFAULT_ROLES, source_path: null };
}

export function loadRoleBenchmarks(vaultDir?: string): { config: RoleBenchmarksConfig | null; source_path: string | null } {
  const dir = resolveVaultRouterDir(vaultDir);
  if (dir) {
    const file = join(dir, "role-benchmarks.json");
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as RoleBenchmarksConfig;
      return { config: parsed, source_path: file };
    }
  }
  return { config: null, source_path: null };
}

export interface TierAvailability {
  routerMode?: "auto" | "local" | "off";
  localGpuAvailable?: boolean;
  edgeAvailable?: boolean;
  frontierAvailable?: boolean;
}

export interface ResolvedRoleRoute {
  role: CognitiveRole;
  selected_tier: WaterfallTier;
  attempted_waterfall: WaterfallTier[];
  fell_back: boolean;
  benchmark: TierBenchmark | null;
}

/**
 * Automatic 4-tier waterfall resolver:
 *   Tier 0 Deterministic -> Tier 1 Local GPU -> Tier 2 Edge/Deep -> Tier 3 Frontier
 * Starts at the role's `primary_tier` (or `tier0_deterministic` when `routerMode === "off"`),
 * falling back cleanly down to `tier0_deterministic` whenever higher tiers are unavailable.
 */
export function resolveRoleWaterfall(
  role: CognitiveRole,
  availability?: TierAvailability,
  vaultDir?: string,
): ResolvedRoleRoute {
  const { config } = loadModelRoles(vaultDir);
  const { config: benchmarks } = loadRoleBenchmarks(vaultDir);
  const def = config.roles[role];
  const mode = availability?.routerMode ?? (process.env.ASTRAL_ROUTER_MODE as "auto" | "local" | "off" | undefined) ?? "auto";

  const isTierAvailable = (tier: WaterfallTier): boolean => {
    if (tier === "tier0_deterministic") return true;
    if (mode === "off") return false;
    if (tier === "tier1_local_gpu") {
      return availability?.localGpuAvailable ?? Boolean(process.env.ASTRAL_LOCAL_LLM_URL);
    }
    if (mode === "local") return false;
    if (tier === "tier2_edge_deep") {
      return availability?.edgeAvailable ?? Boolean(process.env.ASTRAL_EDGE_LLM_URL);
    }
    if (tier === "tier3_frontier") {
      return availability?.frontierAvailable ?? Boolean(process.env.ASTRAL_FRONTIER_LLM_URL);
    }
    return false;
  };

  const primaryIdx = WATERFALL_TIERS.indexOf(def.primary_tier);
  // Build fallback probe order: primary_tier downward to tier0, or if primary is unavailable, try remaining available tiers then tier0
  const probeOrder: WaterfallTier[] = mode === "off"
    ? ["tier0_deterministic"]
    : [
        def.primary_tier,
        ...WATERFALL_TIERS.slice(0, primaryIdx).reverse(),
        ...WATERFALL_TIERS.slice(primaryIdx + 1),
      ];

  const attempted: WaterfallTier[] = [];
  let selected: WaterfallTier = "tier0_deterministic";
  for (const tier of probeOrder) {
    attempted.push(tier);
    if (isTierAvailable(tier)) {
      selected = tier;
      break;
    }
  }

  return {
    role,
    selected_tier: selected,
    attempted_waterfall: attempted,
    fell_back: selected !== def.primary_tier,
    benchmark: benchmarks?.benchmarks?.[role]?.[selected] ?? null,
  };
}
