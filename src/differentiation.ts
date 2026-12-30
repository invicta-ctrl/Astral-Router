// Automatic Deterministic Duplicate Differentiation System (0 LLM calls).
// Precomputes overlap structures once per catalog version bump using inverted posting lists on informative tokens,
// giving O(K) per-query differentiation with zero O(N^2) per-query lag.
import { canonicalAliases, packMeta, type Skill, skills, version } from "./catalog";
import { categoryStarBoost, STAR_REGISTRY } from "./star-registry";
import { CONFLICT_GROUPS } from "./synergies";

export type CandidateMatch = {
  s: Skill;
  score: number;
  base: number;
  use: number;
  spelled: boolean;
  hinted: boolean;
};

export type LearnedHint = { strength: number; here?: boolean };

export type DifferentiationNote = {
  winner: string;
  reason: string;
  specialists: string[];
};

export type DifferentiationResult = {
  winners: CandidateMatch[];
  suppressed: CandidateMatch[];
  differentiationNotes: DifferentiationNote[];
};

const JACCARD_THRESHOLD = 0.45;
const MAX_POSTING_DF = 60;

type OverlapIndex = {
  version: number;
  exactPeers: Map<string, Set<string>>;
  conflictPeers: Map<string, Set<string>>;
  postingList: Map<string, Skill[]> | null;
  skillCategories: Map<string, Set<string>>;
};

let overlapIndex: OverlapIndex | null = null;

const starKey = (s: Skill) => (s.source === "custom" ? s.slug : s.source);

function skillCats(s: Skill): Set<string> {
  const cats = new Set<string>();
  for (const c of packMeta.get(s.source)?.categories ?? []) cats.add(c);
  for (const c of STAR_REGISTRY[starKey(s)]?.primary_categories ?? []) cats.add(c);
  return cats;
}

function getSkillCats(idx: OverlapIndex, s: Skill): Set<string> {
  let cats = idx.skillCategories.get(s.slug);
  if (!cats) idx.skillCategories.set(s.slug, (cats = skillCats(s)));
  return cats;
}

function sharesCategoryBucket(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return true;
  for (const c of a) if (b.has(c)) return true;
  return false;
}

function combinedTokens(s: Skill): Set<string> {
  if (!s.slugWords.size) return s.words;
  let allPresent = true;
  for (const w of s.slugWords) {
    if (!s.words.has(w)) {
      allPresent = false;
      break;
    }
  }
  if (allPresent) return s.words;
  const set = new Set<string>(s.words);
  for (const w of s.slugWords) set.add(w);
  return set;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  if (small.size / big.size < JACCARD_THRESHOLD) return 0;
  let shared = 0;
  for (const w of small) if (big.has(w)) shared++;
  const union = a.size + b.size - shared;
  return union > 0 ? shared / union : 0;
}

/** Builds lightweight exact-alias + conflict-group maps ONCE per catalog version (~0.05ms). */
function getBaseIndex(): OverlapIndex {
  if (overlapIndex && overlapIndex.version === version) return overlapIndex;

  const exactPeers = new Map<string, Set<string>>();
  for (const group of canonicalAliases.values()) {
    if (group.length < 2) continue;
    for (const slug of group) {
      let set = exactPeers.get(slug);
      if (!set) exactPeers.set(slug, (set = new Set()));
      for (const other of group) if (other !== slug) set.add(other);
    }
  }

  const conflictPeers = new Map<string, Set<string>>();
  for (const group of CONFLICT_GROUPS) {
    for (const slug of group) {
      let set = conflictPeers.get(slug);
      if (!set) conflictPeers.set(slug, (set = new Set()));
      for (const other of group) if (other !== slug) set.add(other);
    }
  }

  overlapIndex = {
    version,
    exactPeers,
    conflictPeers,
    postingList: null,
    skillCategories: new Map(),
  };
  return overlapIndex;
}

/** Builds exact-alias, conflict-group, and rare-token inverted posting lists ONCE per catalog version. */
export function precomputeOverlapClusters(): OverlapIndex {
  const idx = getBaseIndex();
  if (idx.postingList) return idx;

  // Build inverted posting list on informative tokens (2 <= df <= MAX_POSTING_DF)
  const rawPostings = new Map<string, Skill[]>();
  for (const s of skills.values()) {
    getSkillCats(idx, s);
    const toks = combinedTokens(s);
    for (const w of toks) {
      if (w.length < 3) continue;
      const list = rawPostings.get(w);
      if (list) list.push(s);
      else rawPostings.set(w, [s]);
    }
  }

  const postingList = new Map<string, Skill[]>();
  for (const [tok, list] of rawPostings) {
    if (list.length >= 2 && list.length <= MAX_POSTING_DF) {
      postingList.set(tok, list);
    }
  }
  idx.postingList = postingList;
  return idx;
}

/** Direct O(min(|A|,|B|)) overlap check between two skills (no full-catalog scan required). */
export function areOverlapping(a: Skill, b: Skill): boolean {
  if (a.slug === b.slug) return false;
  const idx = getBaseIndex();
  if (idx.exactPeers.get(a.slug)?.has(b.slug)) return true;
  if (idx.conflictPeers.get(a.slug)?.has(b.slug)) return true;
  if (!sharesCategoryBucket(getSkillCats(idx, a), getSkillCats(idx, b))) return false;
  return jaccard(combinedTokens(a), combinedTokens(b)) >= JACCARD_THRESHOLD;
}

// ---- Level 1: Explicit user naming ----
const baseSlug = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function hasBoundedToken(text: string, token: string): boolean {
  return new RegExp(`(?:^|[^a-z0-9_/-])${escapeRe(token)}(?:$|[^a-z0-9_/-])`).test(text);
}

/**
 * Returns 2 for an explicit qualified `<pack>/<slug>` match, 1 for a token-bounded bare match, or 0 otherwise.
 * Suppresses bare-basename matches to 0 whenever a sibling alias has a qualified `<pack>/<slug>` verbatim in `text`.
 */
function explicitNameRank(m: CandidateMatch, text: string): number {
  const lowerSlug = m.s.slug.toLowerCase();
  if (lowerSlug.includes("/") && hasBoundedToken(text, lowerSlug)) return 2;

  const bare = baseSlug(lowerSlug);
  const siblings = canonicalAliases.get(bare);
  if (siblings && siblings.some((sib) => sib !== m.s.slug && sib.includes("/") && hasBoundedToken(text, sib.toLowerCase()))) {
    return 0;
  }

  if (m.spelled) return 1;
  if (bare.length >= 4) {
    if (hasBoundedToken(text, bare)) return 1;
    if (bare.includes("-") && hasBoundedToken(text, bare.replaceAll("-", " "))) return 1;
  }
  return 0;
}

// ---- Level 3: Specialist vs generalist domain specificity ----
const DEFENSIVE_RE = /\b(harden\w*|defensive|oauth|password|owasp|secret|pii|sanitiz\w*|redac\w*|secure|security review|auth(?:entic|oriz)\w*)\b/i;
const OFFENSIVE_WEB2_RE = /\b(bug[- ]?bount\w*|bounty|idor|ssrf|xss|sqli|sql injection|auth[- ]?bypass|recon\w*|pentest\w*|exploit\w*|red[- ]?team\w*|hackerone|bugcrowd|burp)\b/i;
const OFFENSIVE_AGENTIC_RE = /\b(mcp[- ]?(?:server[- ]?)?audit|llm[- ]?red[- ]?team\w*|agentic[- ]?(?:app[- ]?)?audit|prompt injection|tool poisoning|bug[- ]?chain\w*|pii[- ]?hunter)\b/i;
const SOC_SIEM_RE = /\b(siem|\bsoc\b|alert triage|mitre\s*att&ck|att&ck|incident response|forensics|threat hunt\w*|yara|sigma|ransomware|containment|aisoc|playbook|splunk|sentinel|kql)\b/i;
const ARCH_DEEPEN_RE = /\b(deepen\w*|refactor\w*|restructur\w*|module boundar\w*|improve.{0,20}architecture|codebase architecture|coupling|cohesion)\b/i;
const ARCH_DDD_RE = /\b(ddd|domain[- ]driven|solid|clean architecture|hexagonal|bounded context|aggregate|software architecture)\b/i;
const SIMPLICITY_RE = /\b(simpl\w*|grug|complex\w*|bloat|over[- ]?engineer\w*|minimal|keep it simple)\b/i;
const CONTRARIAN_RE = /\b(contrarian|devil.?s advocate|challenge|critique|poke holes|stress[- ]?test|assumption)\b/i;

function domainSpecificityScore(s: Skill, categories: string[], text: string): number {
  let score = 0;

  // Offensive agentic/MCP/LLM red-team
  if (OFFENSIVE_AGENTIC_RE.test(text)) {
    if (s.source === "agentic-bughunter") score += 4;
    else if (s.source === "claude-bughunter") score += 2;
  }
  // Offensive Web2 bug bounty
  if (OFFENSIVE_WEB2_RE.test(text) || categories.includes("bug-hunting")) {
    if (s.source === "claude-bughunter" || s.source === "agentic-bughunter") score += 3;
    else if (s.source === "cybersecurity") score += 1;
  }
  // SOC / SIEM / Incident response
  if (SOC_SIEM_RE.test(text) || categories.includes("soc-defense")) {
    if (s.source === "cybersecurity" || s.slug === "aisoc-soc-playbooks") score += 3;
  }
  // Defensive hardening
  if (DEFENSIVE_RE.test(text) && !OFFENSIVE_WEB2_RE.test(text) && !OFFENSIVE_AGENTIC_RE.test(text)) {
    if (s.slug === "security-review" || s.source === "cybersecurity") score += 3;
  }
  // Architecture deepening vs DDD/SOLID vs simplicity vs contrarian
  if (ARCH_DEEPEN_RE.test(text) && s.slug === "improve-codebase-architecture") score += 3;
  if (ARCH_DDD_RE.test(text) && s.slug === "software-architecture") score += 3;
  if (SIMPLICITY_RE.test(text) && s.slug === "grug-brain-skill") score += 3;
  if (CONTRARIAN_RE.test(text) && s.slug === "contrarian") score += 3;

  // Pack category alignment bonus: specialist pack matching active category beats unaligned generalist
  const packCats = STAR_REGISTRY[starKey(s)]?.primary_categories ?? packMeta.get(s.source)?.categories ?? [];
  if (categories.length && packCats.some((c) => categories.includes(c))) {
    score += 1;
  }
  return score;
}

type RankedPeer = {
  m: CandidateMatch;
  explicit: number;
  mandatory: number;
  specificity: number;
  star: number;
  relevance: number;
};

function scorePeer(
  m: CandidateMatch,
  categories: string[],
  text: string,
  mandatorySlugs: Set<string>,
  learned?: Map<string, LearnedHint>,
): RankedPeer {
  const star = categories.length ? categoryStarBoost(starKey(m.s), categories) : 0;
  const learnedDelta = Math.max(-0.35, Math.min(0.35, learned?.get(m.s.slug)?.strength ?? 0));
  return {
    m,
    explicit: explicitNameRank(m, text),
    mandatory: mandatorySlugs.has(m.s.slug) ? 1 : 0,
    specificity: domainSpecificityScore(m.s, categories, text),
    star,
    relevance: m.score + learnedDelta * 2,
  };
}

function comparePeers(a: RankedPeer, b: RankedPeer): { cmp: number; reason: string } {
  if (a.explicit !== b.explicit) return { cmp: b.explicit - a.explicit, reason: "explicitly named" };
  if (a.mandatory !== b.mandatory) return { cmp: b.mandatory - a.mandatory, reason: "mandatory hierarchy tier" };
  if (a.specificity !== b.specificity) return { cmp: b.specificity - a.specificity, reason: "domain specialist" };
  if (Math.abs(a.star - b.star) > 1e-6) return { cmp: b.star - a.star, reason: "category star authority" };
  if (Math.abs(a.relevance - b.relevance) > 1e-6) return { cmp: b.relevance - a.relevance, reason: "task relevance + learning" };
  return { cmp: a.m.s.slug.localeCompare(b.m.s.slug), reason: "deterministic tie-break" };
}

/**
 * Deterministic 6-level duplicate differentiation across top candidate matches.
 * Never suppresses Tier 1 / Tier 2 mandatory skills. Emits compact DifferentiationNotes when overlap exists.
 */
export function differentiateCandidates(
  matches: CandidateMatch[],
  categories: string[],
  task: string,
  mandatorySlugs: Set<string>,
  learned?: Map<string, LearnedHint>,
): DifferentiationResult {
  const idx = getBaseIndex();
  const text = task.toLowerCase();

  // Only differentiate the relevant window (top 36 + any mandatory matches) to keep O(K) tight
  const windowMatches: CandidateMatch[] = [];
  const seenSlugs = new Set<string>();
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!;
    if (i < 36 || mandatorySlugs.has(m.s.slug)) {
      windowMatches.push(m);
      seenSlugs.add(m.s.slug);
    }
  }

  // Group direct overlapping candidates into deterministic clusters without runaway transitive snowballing
  const used = new Set<number>();
  const clusters: CandidateMatch[][] = [];
  for (let i = 0; i < windowMatches.length; i++) {
    if (used.has(i)) continue;
    used.add(i);
    const seed = windowMatches[i]!;
    const cluster: CandidateMatch[] = [seed];
    for (let j = i + 1; j < windowMatches.length; j++) {
      if (used.has(j)) continue;
      const cand = windowMatches[j]!;
      if (areOverlapping(seed.s, cand.s)) {
        used.add(j);
        cluster.push(cand);
      }
    }
    clusters.push(cluster);
  }

  const winners: CandidateMatch[] = [];
  const suppressed: CandidateMatch[] = [];
  const differentiationNotes: DifferentiationNote[] = [];

  for (const cluster of clusters) {
    if (cluster.length === 1) {
      const only = cluster[0]!;
      winners.push(only);
      // Surface exact-basename catalog twins when a chosen candidate has indexed duplicates
      const exactTwins = [...(idx.exactPeers.get(only.s.slug) ?? [])].filter((t) => !seenSlugs.has(t)).sort();
      if (exactTwins.length > 0 && only.score >= 5) {
        const peer = scorePeer(only, categories, text, mandatorySlugs, learned);
        const reason = peer.explicit
          ? "explicitly named"
          : peer.mandatory
            ? "mandatory hierarchy tier"
            : peer.star > 0
              ? "category star authority"
              : "preferred canonical slug";
        differentiationNotes.push({
          winner: only.s.slug,
          reason,
          specialists: exactTwins.slice(0, 4),
        });
      }
      continue;
    }

    const scored = cluster.map((m) => scorePeer(m, categories, text, mandatorySlugs, learned));
    scored.sort((a, b) => comparePeers(a, b).cmp);

    const best = scored[0]!;
    winners.push(best.m);

    const runnerUp = scored[1]!;
    const decidingReason = comparePeers(best, runnerUp).reason;
    const altSpecialists: string[] = [];

    for (let k = 1; k < scored.length; k++) {
      const peer = scored[k]!;
      // Tier 1 & Tier 2 mandatory skills are NEVER suppressed by conflict groups!
      if (mandatorySlugs.has(peer.m.s.slug)) {
        winners.push(peer.m);
      } else {
        suppressed.push(peer.m);
        altSpecialists.push(peer.m.s.slug);
      }
    }

    // Also include any exact-basename twins not in the candidate pool
    for (const twin of [...(idx.exactPeers.get(best.m.s.slug) ?? [])].sort()) {
      if (twin !== best.m.s.slug && !altSpecialists.includes(twin) && !winners.some((w) => w.s.slug === twin)) {
        altSpecialists.push(twin);
      }
    }

    if (altSpecialists.length > 0) {
      differentiationNotes.push({
        winner: best.m.s.slug,
        reason: decidingReason,
        specialists: altSpecialists.slice(0, 4),
      });
    }
  }

  // Re-sort winners by relevance score (preserving primary task-specific skill ordering) with deterministic tie-break
  winners.sort((a, b) => b.score - a.score || a.s.slug.localeCompare(b.s.slug));

  return { winners, suppressed, differentiationNotes };
}
