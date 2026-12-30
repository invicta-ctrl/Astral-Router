// Verified GitHub star registry for category-bounded authority weighting.
// Static verified defaults are tracked in Git; optional local snapshot at data/repo-stars.json overlays them if present.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO } from "./packs";

export type RepoStarEntry = {
  repo: string;
  stars: number;
  fetched_at: string;
  primary_categories: string[];
};

const SNAPSHOT_FILE = join(REPO, "data", "repo-stars.json");

export const DEFAULT_STAR_REGISTRY: Record<string, RepoStarEntry> = {
  gstack: {
    repo: "garrytan/gstack",
    stars: 146478,
    fetched_at: "2026-12-30",
    primary_categories: ["planning", "review", "shipping", "testing", "design"],
  },
  mstack: {
    repo: "mattpocock/skills",
    stars: 361576,
    fetched_at: "2026-12-30",
    primary_categories: ["planning", "architecture", "coding", "review"],
  },
  pstack: {
    repo: "cursor/plugins",
    stars: 31481,
    fetched_at: "2026-12-30",
    primary_categories: ["review", "testing", "coding", "planning"],
  },
  superpowers: {
    repo: "obra/superpowers",
    stars: 345781,
    fetched_at: "2026-12-30",
    primary_categories: ["debugging", "testing", "planning", "architecture", "coding"],
  },
  ecc: {
    repo: "affaan-m/ECC",
    stars: 331936,
    fetched_at: "2026-12-30",
    primary_categories: ["coding", "security", "testing", "architecture", "review"],
  },
  addyosmani: {
    repo: "addyosmani/agent-skills",
    stars: 127505,
    fetched_at: "2026-12-30",
    primary_categories: ["coding", "shipping", "design", "architecture", "review"],
  },
  anthropics: {
    repo: "anthropics/skills",
    stars: 213643,
    fetched_at: "2026-12-30",
    primary_categories: ["coding", "architecture", "general"],
  },
  "ui-ux-pro-max": {
    repo: "nextlevelbuilder/ui-ux-pro-max-skill",
    stars: 176196,
    fetched_at: "2026-12-30",
    primary_categories: ["design"],
  },
  "taste-skill": {
    repo: "Leonxlnx/taste-skill",
    stars: 135216,
    fetched_at: "2026-12-30",
    primary_categories: ["design"],
  },
  ponytail: {
    repo: "DietrichGebert/ponytail",
    stars: 222248,
    fetched_at: "2026-12-30",
    primary_categories: ["review", "coding"],
  },
  caveman: {
    repo: "JuliusBrussee/caveman",
    stars: 129534,
    fetched_at: "2026-12-30",
    primary_categories: ["coding", "review", "shipping"],
  },
  hallmark: {
    repo: "Nutlope/hallmark",
    stars: 73739,
    fetched_at: "2026-12-30",
    primary_categories: ["design"],
  },
  impeccable: {
    repo: "pbakaus/impeccable",
    stars: 133452,
    fetched_at: "2026-12-30",
    primary_categories: ["design"],
  },
  "quadbio-research": {
    repo: "quadbio/research-agent-skills",
    stars: 1,
    fetched_at: "2026-12-30",
    primary_categories: ["research"],
  },
  "deep-research": {
    repo: "Weizhena/Deep-Research-skills",
    stars: 2811,
    fetched_at: "2026-12-30",
    primary_categories: ["research"],
  },
  "agent-research": {
    repo: "lingzhi227/agent-research-skills",
    stars: 515,
    fetched_at: "2026-12-30",
    primary_categories: ["research"],
  },
  cybersecurity: {
    repo: "mukul975/Anthropic-Cybersecurity-Skills",
    stars: 38368,
    fetched_at: "2026-12-30",
    primary_categories: ["security", "soc-defense", "bug-hunting"],
  },
  "claude-bughunter": {
    repo: "elementalsouls/Claude-BugHunter",
    stars: 41320,
    fetched_at: "2026-12-30",
    primary_categories: ["bug-hunting", "security"],
  },
  "agentic-bughunter": {
    repo: "awarexone/Agentic-Bug-Hunter",
    stars: 6434,
    fetched_at: "2026-12-30",
    primary_categories: ["bug-hunting", "security"],
  },
  contrarian: {
    repo: "aaddrick/contrarian",
    stars: 49,
    fetched_at: "2026-12-30",
    primary_categories: ["general", "coding", "architecture", "planning", "review", "research", "security", "soc-defense", "testing"],
  },
  "grug-brain": {
    repo: "drsh4dow/grug-brain-skill",
    stars: 3,
    fetched_at: "2026-12-30",
    primary_categories: ["general", "coding", "architecture", "debugging", "review", "planning", "design", "pc-bridge", "memory"],
  },
  cek: {
    repo: "NeoLabHQ/context-engineering-kit",
    stars: 1915,
    fetched_at: "2026-12-30",
    primary_categories: ["architecture", "coding", "planning", "testing", "review"],
  },
  composio: {
    repo: "ComposioHQ/awesome-claude-skills",
    stars: 82492,
    fetched_at: "2026-12-30",
    primary_categories: ["coding", "research", "general"],
  },
  karpathy: {
    repo: "multica-ai/andrej-karpathy-skills",
    stars: 244028,
    fetched_at: "2026-12-30",
    primary_categories: ["coding", "architecture", "review"],
  },
  "aisoc-soc-playbooks": {
    repo: "beenuar/AiSOC",
    stars: 9923,
    fetched_at: "2026-12-30",
    primary_categories: ["soc-defense", "security"],
  },
};

export function loadStarRegistry(file = SNAPSHOT_FILE): Record<string, RepoStarEntry> {
  const merged: Record<string, RepoStarEntry> = { ...DEFAULT_STAR_REGISTRY };
  if (!existsSync(file)) return merged;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")) as Record<string, unknown>;
    const entries = (raw && typeof raw === "object" && "repos" in raw && raw.repos && typeof raw.repos === "object")
      ? (raw.repos as Record<string, unknown>)
      : raw;
    for (const [key, value] of Object.entries(entries)) {
      if (!value || typeof value !== "object") continue;
      const e = value as Partial<RepoStarEntry>;
      if (
        typeof e.repo === "string" &&
        typeof e.stars === "number" &&
        Number.isFinite(e.stars) &&
        e.stars >= 0 &&
        typeof e.fetched_at === "string" &&
        Array.isArray(e.primary_categories)
      ) {
        merged[key] = {
          repo: e.repo,
          stars: Math.floor(e.stars),
          fetched_at: e.fetched_at,
          primary_categories: e.primary_categories.filter((c): c is string => typeof c === "string" && c.length > 0),
        };
      }
    }
  } catch {
    // fallback to tracked verified defaults
  }
  return merged;
}

export const STAR_REGISTRY: Record<string, RepoStarEntry> = loadStarRegistry();

const maxLogStars = Math.max(
  1e-9,
  ...Object.values(STAR_REGISTRY).map((e) => Math.log10(1 + Math.max(0, e.stars))),
);

/** Normalized log10(1 + stars) weight in [0, 1] across all registered packs. */
export function starWeight(packName: string): number {
  const entry = STAR_REGISTRY[packName];
  if (!entry || entry.stars <= 0) return 0;
  return Math.log10(1 + entry.stars) / maxLogStars;
}

/** Applies star authority strictly within categories where the pack holds primary_categories authority. */
export function categoryStarBoost(packName: string, categories: string[]): number {
  if (!categories.length) return 0;
  const entry = STAR_REGISTRY[packName];
  if (!entry) return 0;
  if (!categories.some((c) => entry.primary_categories.includes(c))) return 0;
  return starWeight(packName);
}
