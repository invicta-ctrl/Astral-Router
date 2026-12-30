// Routing that learns from use, per project. A log of route and read events in data/memory.db, on this PC only.
// Never the text of a task: only its stemmed words that the skill catalog already uses. Signed-in remote clients (a phone)
// share the log; ASTRAL_REMOTE_LEARNING=off leaves them out.
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { named } from "./catalog";
import { dataDir, db } from "./memory/db";
import { findProject, registerProject, writeAtomic } from "./memory/projects";
import { type Learned, type RouteOptions, routeText, taskWords, weight } from "./router";

const WAIT_MS = 50; // for another process's lock: after that, nothing is recorded
const LINK_MS = 30 * 60_000; // a read this long after a route belongs to it; also one use per skill in this time
const DAY_MS = 86_400_000;
const HALF_LIFE_MS = 45 * DAY_MS;
export const MAX_EVENTS = 20_000;
const RECENT = 3000; // the newest reads, and offers, that a route weighs: keeps a prompt quick with a full log
const MIN_USES = 2;
const MIN_LIKE = 0.3; // how alike two tasks' words must be
const HALF_STRENGTH = 2; // the evidence (fresh, same-project, same-words uses) that gives strength 0.5
const OTHER_STACK = 0.5; // another project that shares a technology
const ELSEWHERE = 0.25; // any other
const UNPLACED = 0.5; // any project, for a remote client that named none: it may well be about that one
/** Where remote work goes that names no project. No folder can get this name. */
const REMOTE = "~remote";
// Skills opened in one sitting are tied: what fires together wires together, with a ceiling and forgetting. Worked out from
// the reads when a route asks, so there is no table to keep and no job to run.
const STEP = 0.15; // how far one shared sitting moves a tie towards 1
const TIED = 0.35; // shown from the third sitting: once or twice is chance
const IGNORED_AFTER = 5; // offers of a skill nobody ever read
const NEW_READS = 10; // or a day: when the index is rebuilt

type Profile = { slug: string; stack: string[]; preferredPacks?: string[] };
type Kind = "route" | "gap" | "read";
type Event = { id: number; kind: Kind; project: string; stack: string; words: string; skills: string; at: number };
type OutcomeRow = { id: number; project: string; stack: string; slug: string; ok: number; via: string; at: number };

// Incremental in-memory learning cache keyed by DB path + max event/outcome IDs (cuts adjustments/partners to <2ms).
interface LearnCache {
  dbKey: string;
  lastId: number;
  lastOutcomeId: number;
  reads: Event[];
  routes: Event[];
  outcomes: OutcomeRow[];
  taken: Set<string>;
  readInverted: Map<string, Event[]>;
  routeInverted: Map<string, Event[]>;
  partnersTies: Map<string, { weight: number; at: number }>;
}
let cache: LearnCache | null = null;
let cacheHits = 0;
let cacheMisses = 0;

export function learnCacheStats() {
  return { hits: cacheHits, misses: cacheMisses, loaded: cache !== null, last_event_id: cache?.lastId ?? 0 };
}

export function resetLearnCache() {
  cache = null;
}

function indexEventWords(map: Map<string, Event[]>, e: Event) {
  const seen = new Set<string>();
  for (const w of split(e.words)) {
    if (!w || seen.has(w)) continue;
    seen.add(w);
    const list = map.get(w);
    if (list) list.push(e);
    else map.set(w, [e]);
  }
}

function buildPartnerTies(readsAsc: Event[]): Map<string, { weight: number; at: number }> {
  const ties = new Map<string, { weight: number; at: number }>();
  const sitting = new Map<string, Event[]>();
  const left = (t: { weight: number; at: number } | undefined, at: number) => (t ? t.weight * fade(at - t.at) : 0);
  for (const e of readsAsc) {
    const recent = (sitting.get(e.project) ?? []).filter((r) => e.at - r.at < LINK_MS && r.skills !== e.skills);
    for (const r of recent) {
      const key = [r.skills, e.skills].sort().join("\n");
      const old = left(ties.get(key), e.at);
      ties.set(key, { weight: old + STEP * (1 - old), at: e.at });
    }
    sitting.set(e.project, [...recent, e]);
  }
  return ties;
}

function getLearnCache(d: ReturnType<typeof store>): LearnCache {
  const dbKey = dataDir();
  const maxRow = d.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM events").get() as { maxId: number } | null;
  const maxOut = d.query("SELECT COALESCE(MAX(id), 0) AS maxId FROM outcomes").get() as { maxId: number } | null;
  const maxId = Number(maxRow?.maxId ?? 0);
  const maxOutcomeId = Number(maxOut?.maxId ?? 0);
  if (cache && cache.dbKey === dbKey && cache.lastId === maxId && cache.lastOutcomeId === maxOutcomeId) {
    cacheHits++;
    return cache;
  }
  cacheMisses++;
  const reads = d.query("SELECT id, kind, project, stack, words, skills, at FROM events WHERE kind = 'read' ORDER BY id DESC LIMIT ?").all(RECENT) as Event[];
  const routes = d.query("SELECT id, kind, project, stack, words, skills, at FROM events WHERE kind = 'route' AND words != '' AND skills != '' ORDER BY id DESC LIMIT ?").all(RECENT) as Event[];
  const outcomes = d.query("SELECT id, project, stack, slug, ok, via, at FROM outcomes ORDER BY id DESC LIMIT ?").all(RECENT) as OutcomeRow[];
  const taken = new Set((d.query("SELECT DISTINCT skills FROM events WHERE kind = 'read'").all() as Event[]).map((e) => e.skills));
  const readInverted = new Map<string, Event[]>();
  for (const e of reads) if (e.words && e.skills) indexEventWords(readInverted, e);
  const routeInverted = new Map<string, Event[]>();
  for (const e of routes) indexEventWords(routeInverted, e);
  const partnersTies = buildPartnerTies([...reads].reverse());
  cache = { dbKey, lastId: maxId, lastOutcomeId: maxOutcomeId, reads, routes, outcomes, taken, readInverted, routeInverted, partnersTies };
  return cache;
}

// Read-only, mtime-cached loader for Cortex's tool-friction digest (fail-safe).
let frictionCache: { path: string; mtimeMs: number; errorsByTool: Map<string, number> } | null = null;
export function readToolFriction(): Map<string, number> {
  try {
    const aiDir = process.env.ASTRAL_AI_SESSIONS_DIR
      ? resolve(process.env.ASTRAL_AI_SESSIONS_DIR)
      : resolve(import.meta.dir, "..", "..", "ai-sessions");
    const file = join(aiDir, "digests", "tool-friction.md");
    if (!existsSync(file)) return new Map();
    const mtimeMs = statSync(file).mtimeMs;
    if (frictionCache && frictionCache.path === file && frictionCache.mtimeMs === mtimeMs) {
      return frictionCache.errorsByTool;
    }
    const map = new Map<string, number>();
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      // Matches markdown rows like `| bash | 42 | 8 |` or `- bash: 8 errors`
      const tbl = /^\|\s*([a-z0-9_.:-]+)\s*\|\s*\d+\s*\|\s*(\d+)\s*\|/i.exec(line);
      if (tbl && Number(tbl[2]) > 0) map.set(tbl[1]!.toLowerCase(), Number(tbl[2]));
    }
    frictionCache = { path: file, mtimeMs, errorsByTool: map };
    return map;
  } catch {
    return new Map();
  }
}

const enabled = () => process.env.ASTRAL_LEARNING?.toLowerCase() !== "off";
const remoteEnabled = () => enabled() && process.env.ASTRAL_REMOTE_LEARNING?.toLowerCase() !== "off";

/** Learning must never fail or hold up a route or a read: a locked or broken database just means nothing happens. */
function quietly<T>(work: () => T, on = enabled): T | undefined {
  if (!on()) return undefined;
  try {
    return work();
  } catch {
    return undefined;
  }
}

function store() {
  const d = db(WAIT_MS);
  if (!d.inTransaction) d.run("PRAGMA synchronous = NORMAL"); // a usage log is not worth a disk flush per prompt
  return d;
}

const split = (list: string, by: string | RegExp = " ") => (list ? list.split(by) : []);
const fade = (age: number) => 0.5 ** (Math.max(0, age) / HALF_LIFE_MS);
/** How alike the current words and a past list are, 0 to 1 (IDF-weighted cosine / overlap). One very common shared word is no likeness. */
function likeness(asked: string[]) {
  const current = new Set(asked);
  const weights = new Map<string, number>();
  const of = (w: string) => weights.get(w) ?? weights.set(w, weight(w)).get(w)!;
  let mineSq = 0;
  for (const w of current) {
    const wt = of(w);
    mineSq += wt * wt;
  }
  const mineNorm = Math.sqrt(mineSq) || 1;
  return (past: string) => {
    let dot = 0, shared = 0, theirsSq = 0;
    for (const w of split(past)) {
      const wt = of(w);
      theirsSq += wt * wt;
      if (current.has(w)) {
        dot += wt * wt;
        shared += wt;
      }
    }
    if (shared < 2 || theirsSq <= 0) return 0;
    return dot / (mineNorm * Math.sqrt(theirsSq));
  };
}

const profile = (cwd: string) => {
  try {
    return registerProject(cwd, WAIT_MS);
  } catch {
    return undefined;
  }
};

// ---- recording ----
function add(kind: Kind, project: string, stack: string, list: string[], slugs: string[], at: number) {
  const d = store();
  const { lastInsertRowid } = d.query("INSERT INTO events (kind, project, stack, words, skills, at) VALUES (?, ?, ?, ?, ?, ?)")
    .run(kind, project, stack, list.join(" "), slugs.join("\n"), at);
  d.query("DELETE FROM events WHERE id <= ?").run(Number(lastInsertRowid) - MAX_EVENTS);
}

export function recordRoute(asked: string[], project: Profile | undefined, offered: string[], via: "hook" | "tool", now = Date.now()) {
  add(via === "tool" && !offered.length ? "gap" : "route", project?.slug ?? "", project?.stack.join(" ") ?? "", asked, offered, now);
}

/** Records outcome feedback (+boost for clean completions, gentle dampen for repeated failures). */
export function recordOutcome(slug: string, project: Profile | undefined, success: boolean, via: "tool" | "bus" | "hook" = "tool", now = Date.now()) {
  quietly(() => {
    const d = store();
    const { lastInsertRowid } = d.query("INSERT INTO outcomes (project, stack, slug, ok, via, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(project?.slug ?? "", project?.stack.join(" ") ?? "", slug, success ? 1 : 0, via, now);
    d.query("DELETE FROM outcomes WHERE id <= ?").run(Number(lastInsertRowid) - MAX_EVENTS);
  });
}

type Asked = { words: string; project: string; stack: string };

/**
 * A skill was opened: it takes the words of the route it came from. A remote client's is known. On this PC it is the last
 * one in the same project (in any, without a project).
 */
export function recordRead(slug: string, project: Profile | undefined, extra: string[] = [], now = Date.now(), route?: Asked) {
  const d = store();
  d.transaction(() => {
    const newest = (where: string, ...values: string[]) => d.query(
      `SELECT * FROM events WHERE kind != 'read' AND at BETWEEN ?1 AND ?2 ${where} ORDER BY at DESC, id DESC LIMIT 1`,
    ).get(now - LINK_MS, now, ...values) as Event | null;
    const link: Asked | null = route ?? (project ? newest("AND project = ?3", project.slug) : newest("AND project != ?3", REMOTE));
    // without a project of its own, the last route that names one says where the work is
    const from = project ? undefined : link?.project ? link : newest("AND project NOT IN ('', ?3)", REMOTE);
    const where = project?.slug ?? from?.project ?? "";
    const list = [...new Set([...split(link?.words ?? ""), ...extra])];
    const earlier = d.query("SELECT id, words FROM events WHERE kind = 'read' AND skills = ? AND project = ? AND at BETWEEN ? AND ?")
      .get(slug, where, now - LINK_MS, now) as { id: number; words: string } | null;
    if (earlier && (earlier.words || !list.length)) return;
    if (earlier) d.query("DELETE FROM events WHERE id = ?").run(earlier.id);
    add("read", where, project?.stack.join(" ") ?? from?.stack ?? "", list, [slug], now);
  }).immediate();
}

// ---- learning ----
/** Per skill, what past use says for these words in this project: a strength from -1 to 1. */
export function adjustments(asked: string[], project: Profile | undefined, now = Date.now()) {
  const learned = new Map<string, Learned>();
  if (!asked.length) return learned;
  const alike = likeness(asked);
  const d = store();
  const c = getLearnCache(d);

  // Candidate read events via inverted index (avoids scanning unrelated events)
  const readCandidates = new Set<Event>();
  for (const w of asked) {
    const list = c.readInverted.get(w);
    if (list) for (const e of list) readCandidates.add(e);
  }

  const used = new Map<string, { uses: number; here: number; evidence: number }>();
  for (const e of readCandidates) {
    const like = alike(e.words);
    if (like < MIN_LIKE) continue;
    const here = !!project && e.project === project.slug;
    const scope = here ? 1 : project?.slug === REMOTE ? UNPLACED : split(e.stack).some((s) => project?.stack.includes(s)) ? OTHER_STACK : ELSEWHERE;
    const u = used.get(e.skills) ?? { uses: 0, here: 0, evidence: 0 };
    u.uses++;
    if (here) u.here++;
    u.evidence += like * scope * fade(now - e.at);
    used.set(e.skills, u);
  }
  for (const [slug, u] of used) {
    if (u.uses >= MIN_USES) learned.set(slug, { strength: u.evidence / (u.evidence + HALF_STRENGTH), here: u.here >= MIN_USES && project?.slug !== REMOTE });
  }

  // Candidate route events via inverted index for ignored-offer dampening
  const routeCandidates = new Set<Event>();
  for (const w of asked) {
    const list = c.routeInverted.get(w);
    if (list) for (const e of list) routeCandidates.add(e);
  }
  const offers = new Map<string, { n: number; last: number }>();
  for (const e of routeCandidates) {
    const ignored = split(e.skills, "\n").filter((slug) => !c.taken.has(slug));
    if (!ignored.length || alike(e.words) < MIN_LIKE) continue;
    for (const slug of ignored) {
      const o = offers.get(slug) ?? { n: 0, last: 0 };
      offers.set(slug, { n: o.n + 1, last: Math.max(o.last, e.at) });
    }
  }
  for (const [slug, o] of offers) if (o.n >= IGNORED_AFTER) learned.set(slug, { strength: -fade(now - o.last) });

  // Outcome-weighted adjustments (+0.25 max boost for completions, -0.35 max dampen for failures)
  const outcomeDelta = new Map<string, number>();
  for (const e of c.outcomes) {
    const here = !project || !e.project || e.project === project.slug;
    const scale = here ? 1 : 0.4;
    const sign = e.ok ? 0.12 : -0.18;
    const cur = outcomeDelta.get(e.slug) ?? 0;
    outcomeDelta.set(e.slug, cur + sign * scale * fade(now - e.at));
  }
  for (const [slug, delta] of outcomeDelta) {
    const prev = learned.get(slug);
    const clamped = Math.max(-0.35, Math.min(0.25, delta));
    const nextStrength = Math.max(-1, Math.min(1, (prev?.strength ?? 0) + clamped));
    if (Math.abs(nextStrength) > 0.05) {
      learned.set(slug, { strength: nextStrength, here: prev?.here });
    }
  }
  return learned;
}

/** Per skill, the skills opened with it again and again, the strongest first. */
export function partners(now = Date.now()) {
  const c = getLearnCache(store());
  const left = (t: { weight: number; at: number } | undefined, at: number) => (t ? t.weight * fade(at - t.at) : 0);
  const found = new Map<string, string[]>();
  for (const [key, tie] of [...c.partnersTies].filter(([, t]) => left(t, now) >= TIED).sort((a, b) => left(b[1], now) - left(a[1], now) || a[0].localeCompare(b[0]))) {
    const [a, b] = key.split("\n") as [string, string];
    for (const [one, other] of [[a, b], [b, a]] as const) found.set(one, [...(found.get(one) ?? []), other]);
  }
  return found;
}

/** Runs a route with what was learned, and records that it happened. */
export function learnedRoute<T>(
  task: string, options: RouteOptions, project: Profile | undefined, via: "hook" | "tool",
  run: (options: RouteOptions) => T, now = Date.now(), picked?: (asked: string[], offered: string[]) => void,
): T {
  const asked = quietly(() => taskWords(task));
  if (!asked) return run(options);
  let offered: string[] = [];
  const result = run({
    ...options,
    learned: quietly(() => adjustments(asked, project, now)),
    partners: quietly(() => partners(now)),
    onPick: (chosen) => (offered = chosen.map((s) => s.slug)),
  });
  quietly(() => recordRoute(asked, project, offered, via, now));
  picked?.(asked, offered);
  return result;
}

// ---- the local MCP server's side ----
let client: { project: Profile | undefined; until: number } | undefined; // the folder a client named, for the reads that follow
let own: Profile | undefined; // the server's working folder
let searched = ""; // the last long-tail query: kept in memory only

const currentProject = () => client && Date.now() < client.until ? client.project : (own ??= profile(process.cwd()));

export function localRoute(task: string, { cwd, ...options }: RouteOptions & { cwd?: string }) {
  searched = "";
  client = undefined; // a route without a folder must not inherit the last one's project
  if (cwd) {
    const project = profile(cwd);
    client = { project, until: Date.now() + LINK_MS };
    options.stack ??= project?.stack;
    options.boost ??= project?.preferredPacks;
  }
  const project = enabled() ? currentProject() : undefined;
  const text = learnedRoute(task, options, project, "tool", (o) => routeText(task, o));
  quietly(rebuildIfDue);
  return text;
}

export function noteSearch(query: string) {
  searched = query;
}

/** After read_skill succeeded: a skill's main file counts as a use. */
export function noteRead(path: string) {
  quietly(() => {
    const skill = named(path);
    if (!skill?.main) return;
    // a long-tail skill was looked for by name: what was searched for is part of the topic
    recordRead(skill.slug, currentProject(), skill.slug.startsWith("aas/") ? taskWords(searched) : []);
    rebuildIfDue();
  });
}

// ---- remote clients, over HTTP ----
// Every request gets a new server, and one process serves them all, so what a client is doing is kept here by its sign-in.
// In memory only. Its chats share a sign-in: a read goes to the route that offered the skill, not just to the last one.
type Remote = { routes: (Asked & { offered: string[]; at: number })[]; searched: string };
const remotes = new Map<string, Remote>();
const MAX_REMOTES = 50, MAX_ROUTES = 20;

function remote(client: string) {
  const state = remotes.get(client) ?? { routes: [], searched: "" };
  remotes.delete(client); // back in as the newest
  remotes.set(client, state);
  if (remotes.size > MAX_REMOTES) remotes.delete(remotes.keys().next().value!);
  return state;
}

export function remoteRoute(task: string, { project: name, ...options }: RouteOptions & { project?: string }, client: string, now = Date.now()) {
  if (!remoteEnabled()) return routeText(task, options);
  const known = quietly(() => findProject(name, task));
  options.stack ??= known?.stack;
  options.boost ??= known?.preferredPacks;
  const project = known ?? { slug: REMOTE, stack: [] };
  const text = learnedRoute(task, options, project, "tool", (o) => routeText(task, o), now, (asked, offered) => {
    const state = remote(client);
    state.searched = "";
    state.routes = [{ words: asked.join(" "), project: project.slug, stack: project.stack.join(" "), offered, at: now }, ...state.routes].slice(0, MAX_ROUTES);
  });
  quietly(rebuildIfDue);
  return text;
}

export function remoteSearch(query: string, client: string) {
  if (remoteEnabled()) remote(client).searched = query;
}

export function remoteRead(path: string, client: string, now = Date.now()) {
  quietly(() => {
    const skill = named(path);
    if (!skill?.main) return;
    const { routes, searched } = remote(client);
    const recent = routes.filter((r) => now - r.at < LINK_MS);
    const from = recent.find((r) => r.offered.includes(skill.slug)) ?? recent[0] ?? { words: "", project: REMOTE, stack: "" };
    recordRead(skill.slug, { slug: from.project, stack: split(from.stack) }, skill.slug.startsWith("aas/") ? taskWords(searched) : [], now, from);
    rebuildIfDue();
  }, remoteEnabled);
}

/** What a remote client may see: no folder, only the project it last worked on. */
export function remoteStats(client: string) {
  const last = remotes.get(client)?.routes[0]?.project;
  return statsText(undefined, Date.now(), { slug: last ?? REMOTE, stack: [] });
}

// ---- the index: derived from the events, for people to read ----
type Count = { uses: number; score: number; last: number };

function tally<K>(map: Map<K, Count>, key: K, e: Event, now: number) {
  const c = map.get(key) ?? { uses: 0, score: 0, last: 0 };
  map.set(key, { uses: c.uses + 1, score: c.score + fade(now - e.at), last: Math.max(c.last, e.at) });
}
const inner = <K, V>(map: Map<K, Map<string, V>>, key: K) => map.get(key) ?? map.set(key, new Map()).get(key)!;
const ranked = <K>(map: Map<K, Count>) => [...map].sort((a, b) => b[1].score - a[1].score || String(a[0]).localeCompare(String(b[0])));

function summary(now: number) {
  const events = store().query("SELECT * FROM events ORDER BY id").all() as Event[];
  const projects = new Map<string, Map<string, Count>>();
  const topics = new Map<string, Map<string, Count>>();
  const gaps = new Map<string, Map<string, Count>>(); // word -> the long-tail skills opened for it ("" for none)
  const missed: string[][] = []; // the topics of each request that no skill covered
  const longtail = new Map<string, Count>();
  const counts: Record<Kind, number> = { route: 0, gap: 0, read: 0 };
  for (const e of events) {
    counts[e.kind]++;
    const aas = e.kind === "read" && e.skills.startsWith("aas/");
    const about = split(e.words).filter((w) => weight(w) >= 2); // very common words are no topic
    if (e.kind === "read") tally(inner(projects, e.project), e.skills, e, now);
    if (aas) tally(longtail, e.skills, e, now);
    if (e.kind === "gap" || aas) missed.push(about.filter((w) => !w.startsWith("cat:")));
    for (const w of about) {
      if (e.kind === "read") tally(inner(topics, w), e.skills, e, now);
      if (e.kind === "gap" || aas) tally(inner(gaps, w), aas ? e.skills : "", e, now);
    }
  }
  const date = (at: number) => new Date(at).toISOString().slice(0, 10);
  return {
    counts,
    lastRead: events.findLast((e) => e.kind === "read")?.id ?? 0,
    projects: Object.fromEntries([...projects].map(([slug, skills]) =>
      [slug, ranked(skills).slice(0, 10).map(([skill, c]) => ({ skill, uses: c.uses, lastUsed: date(c.last) }))])),
    topics: Object.fromEntries([...topics]
      .map(([word, skills]) => ({ word, skill: ranked(skills)[0]![0], uses: ranked(skills)[0]![1].uses }))
      .filter((t) => t.uses >= MIN_USES)
      .sort((a, b) => b.uses - a.uses || a.word.localeCompare(b.word))
      .slice(0, 100)
      .map((t) => [t.word, { skill: t.skill, uses: t.uses }])),
    gaps: subjects([...gaps]
      .map(([word, skills]) => ({
        word,
        also: [] as string[],
        count: [...skills.values()].reduce((sum, c) => sum + c.uses, 0),
        skills: ranked(skills).map(([skill]) => skill).filter(Boolean).slice(0, 3),
      }))
      .sort((a, b) => b.count - a.count || a.word.localeCompare(b.word)), missed)
      .slice(0, 20),
    longtail: ranked(longtail).slice(0, 20).map(([skill, c]) => ({ skill, uses: c.uses })),
  };
}

/**
 * One subject instead of its words one by one: a word is folded into a more frequent one when they came together at least
 * twice, and in most of its own requests. The requests are a handful of stems each, too short for topic models to be stable.
 */
function subjects<T extends { word: string; also: string[] }>(found: T[], missed: string[][]): T[] {
  const heads: T[] = [];
  for (const g of found) {
    const mine = missed.filter((list) => list.includes(g.word));
    const head = heads.find((h) => {
      const together = mine.filter((list) => list.includes(h.word)).length;
      return together >= MIN_USES && together * 2 > mine.length;
    });
    if (head) head.also.push(g.word);
    else heads.push(g);
  }
  return heads;
}

const subject = (g: { word: string; also: string[]; count: number }) => `${[g.word, ...g.also.slice(0, 3)].join(", ")} (${g.count})`;

function gapsText({ gaps, longtail }: ReturnType<typeof summary>) {
  const command = (skill: string) => {
    try {
      return `bun run add skill "${named(skill)!.root.replaceAll("\\", "/")}"`;
    } catch {
      return "(no longer on disk)";
    }
  };
  return [
    "# Gaps: what the skill catalog did not cover",
    "",
    "Rebuilt from the usage log, so edits are lost. Words are stems. Nothing is added by itself.",
    "",
    "## Uncovered topics",
    ...gaps.map((g) => `- ${subject(g)}${g.skills.length ? `: ${g.skills.join(", ")}` : ""}`),
    "",
    "## Long-tail skills opened",
    ...longtail.map((l) => `- ${l.skill} (${l.uses}): ${command(l.skill)}`),
    "",
  ].join("\n");
}

const indexFile = () => join(dataDir(), "learned.json");

export function rebuild(now = Date.now()) {
  const all = summary(now);
  const { lastRead, projects, topics } = all;
  const index = { version: 1, builtAt: new Date(now).toISOString(), lastRead, projects, topics };
  writeAtomic(indexFile(), JSON.stringify(index, null, 2) + "\n", WAIT_MS);
  writeAtomic(join(dataDir(), "gaps.md"), gapsText(all), WAIT_MS);
}

/** After 10 new reads or a day. Only the MCP server calls this: a hook never waits for it. */
export function rebuildIfDue(now = Date.now()) {
  let prior: { builtAt?: string; lastRead?: number } = {};
  try {
    prior = JSON.parse(readFileSync(indexFile(), "utf8"));
  } catch {
    // none yet, or damaged: build it
  }
  if (now - Date.parse(prior.builtAt ?? "") < DAY_MS) {
    const added = store().query("SELECT count(*) AS n FROM events WHERE kind = 'read' AND id > ?")
      .get(prior.lastRead ?? 0) as { n: number };
    if (added.n < NEW_READS) return false;
  }
  rebuild(now);
  return true;
}

export function forget() {
  db().run("DELETE FROM events");
  for (const file of ["learned.json", "gaps.md"]) rmSync(join(dataDir(), file), { force: true });
  return "Forgot what routing had learned. Memories and projects are untouched.";
}

export function statsText(cwd?: string, now = Date.now(), of?: Profile) {
  const project = of ?? (cwd ? profile(cwd) : currentProject());
  const s = summary(now);
  const { route, gap, read } = s.counts;
  const list = (title: string, items: string[]) => [`${title}:`, ...(items.length ? items.map((i) => `  ${i}`) : ["  none yet"])];
  const top = project ? s.projects[project.slug] ?? [] : [];
  const state = !enabled() ? "off (ASTRAL_LEARNING=off): nothing is recorded or applied"
    : remoteEnabled() ? "on" : "on for this PC, off for remote clients (ASTRAL_REMOTE_LEARNING=off)";
  return [
    `Learning is ${state}.`,
    `Events: ${route + gap + read} of at most ${MAX_EVENTS} (${route} routes, ${read} reads, ${gap} with no skill).`,
    ...list(project?.slug === REMOTE ? "Top skills on remote clients (no project named)" : project ? `Top skills in ${project.slug}` : "Top skills (no project for this folder)",
      top.map((t) => `${t.skill} (${t.uses} uses, last ${t.lastUsed})`)),
    ...list("Learned topics", Object.entries(s.topics).slice(0, 15).map(([w, t]) => `${w} -> ${t.skill} (${t.uses})`)),
    ...list("Uncovered topics", s.gaps.slice(0, 10).map((g) => `${subject(g)} ${g.skills.join(", ")}`.trim())),
    ...list("Long-tail skills opened", s.longtail.slice(0, 10).map((l) => `${l.skill} (${l.uses})`)),
  ].join("\n");
}
