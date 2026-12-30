// Routing that learns from use, per project. A log of route and read events in data/memory.db, on this PC only.
// Never the text of a task: only its stemmed words that the skill catalog already uses. Signed-in remote clients (a phone)
// share the log; ASTRAL_REMOTE_LEARNING=off leaves them out.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { named } from "./catalog";
import { dataDir, db, JOB_BANDIT_SCHEMA } from "./memory/db";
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
  partnersTies: Map<string, { weight: number; at: number }> | null;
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
  const maxAll = d.query("SELECT COALESCE((SELECT MAX(id) FROM events), 0) AS maxId, COALESCE((SELECT MAX(id) FROM outcomes), 0) AS maxOut").get() as { maxId: number; maxOut: number } | null;
  const maxId = Number(maxAll?.maxId ?? 0);
  const maxOutcomeId = Number(maxAll?.maxOut ?? 0);
  if (cache && cache.dbKey === dbKey && cache.lastId === maxId && cache.lastOutcomeId === maxOutcomeId) {
    cacheHits++;
    return cache;
  }
  cacheMisses++;
  if (maxId === 0 && maxOutcomeId === 0) {
    cache = {
      dbKey,
      lastId: 0,
      lastOutcomeId: 0,
      reads: [],
      routes: [],
      outcomes: [],
      taken: new Set(),
      readInverted: new Map(),
      routeInverted: new Map(),
      partnersTies: null,
    };
    return cache;
  }
  const reads = maxId > 0 ? (d.query("SELECT id, kind, project, stack, words, skills, at FROM events WHERE kind = 'read' ORDER BY id DESC LIMIT ?").all(RECENT) as Event[]) : [];
  const routes = maxId > 0 ? (d.query("SELECT id, kind, project, stack, words, skills, at FROM events WHERE kind = 'route' AND words != '' AND skills != '' ORDER BY id DESC LIMIT ?").all(RECENT) as Event[]) : [];
  const outcomes = maxOutcomeId > 0 ? (d.query("SELECT id, project, stack, slug, ok, via, at FROM outcomes ORDER BY id DESC LIMIT ?").all(RECENT) as OutcomeRow[]) : [];
  const taken = reads.length > 0 ? new Set((d.query("SELECT DISTINCT skills FROM events WHERE kind = 'read'").all() as Event[]).map((e) => e.skills)) : new Set<string>();
  const readInverted = new Map<string, Event[]>();
  for (const e of reads) if (e.words && e.skills) indexEventWords(readInverted, e);
  const routeInverted = new Map<string, Event[]>();
  for (const e of routes) indexEventWords(routeInverted, e);
  cache = { dbKey, lastId: maxId, lastOutcomeId: maxOutcomeId, reads, routes, outcomes, taken, readInverted, routeInverted, partnersTies: null };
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
  const rowid = Number(lastInsertRowid);
  if (rowid > MAX_EVENTS) d.query("DELETE FROM events WHERE id <= ?").run(rowid - MAX_EVENTS);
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
    const rowid = Number(lastInsertRowid);
    if (rowid > MAX_EVENTS) d.query("DELETE FROM outcomes WHERE id <= ?").run(rowid - MAX_EVENTS);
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
  c.partnersTies ??= buildPartnerTies([...c.reads].reverse());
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
  let hasDirectMatch = true;
  const result = run({
    ...options,
    learned: quietly(() => adjustments(asked, project, now)),
    ...(via === "tool" ? { partners: quietly(() => partners(now)) } : {}),
    onPick: (chosen, meta) => {
      offered = chosen.map((s) => s.slug);
      if (meta) hasDirectMatch = meta.hasDirectMatch;
      options.onPick?.(chosen, meta);
    },
  });
  const loggedOffered = hasDirectMatch ? offered : [];
  quietly(() => recordRoute(asked, project, loggedOffered, via, now));
  picked?.(asked, loggedOffered);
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

// ---- per-job / model contextual bandit (self-healing, bounded gain) ----
export const BANDIT_MAX_GAIN = 0.20;
export const BANDIT_HALF_LIFE_DAYS = 10;
export const BANDIT_EXPLORATION_EPSILON = 0.08;
export const BANDIT_UCB_C = 0.15;

const BANDIT_LATENCY_ALPHA = 0.25;
const BANDIT_LATENCY_BUDGET_MS = 2000;
const BANDIT_LATENCY_MAX_PENALTY = 0.08;
const BANDIT_MIN_SCORE_FLOOR = 0.01;
const BANDIT_HALF_LIFE_MIN_DAYS = 7;
const BANDIT_HALF_LIFE_MAX_DAYS = 14;

let banditExplored = 0;

export type BanditArm = {
  pulls: number;
  successes: number;
  failures: number;
  latencyEmaMs: number;
  lastUpdatedMs: number;
};

type BanditRow = {
  job_type: string;
  model_id: string;
  language_bucket: string;
  domain: string;
  pulls: number;
  successes: number;
  failures: number;
  latency_ema_ms: number;
  last_updated_ms: number;
};

export type JobOutcomeInput = {
  jobType: string;
  modelId: string;
  languageBucket: string;
  domain: string;
  success: boolean;
  latencyMs: number;
  now?: number;
  halfLifeDays?: number;
};

export type BanditScoreOpts = {
  maxGain?: number;
  halfLifeDays?: number;
  ucbC?: number;
  latencyBudgetMs?: number;
};

export type BanditScoreResult = {
  boundedGain: number;
  ucbBonus: number;
  decay: number;
  successRate: number;
  latencyPenalty: number;
};

export type BanditCandidate = {
  modelId: string;
  baseScore: number;
};

export type SelectJobRouteInput = {
  jobType: string;
  languageBucket: string;
  domain: string;
  candidates: BanditCandidate[];
  now?: number;
  rng?: () => number;
  epsilon?: number;
  opts?: BanditScoreOpts;
};

export type BanditCandidateScore = {
  modelId: string;
  baseScore: number;
  boundedGain: number;
  ucbBonus: number;
  totalScore: number;
  pulls: number;
  latencyEmaMs: number;
};

export type SelectJobRouteResult = {
  selected: string;
  explored: boolean;
  scores: BanditCandidateScore[];
};

export type BanditSummary = {
  arms: number;
  explored: number;
  clamped: number;
  minGain: number;
  maxGain: number;
  bounds: [number, number];
  epsilon: number;
  halfLifeDays: number;
};

const clampBanditGain = (value: number, maxGain = BANDIT_MAX_GAIN) =>
  Math.max(-maxGain, Math.min(maxGain, value));

const clampHalfLife = (days?: number) =>
  days !== undefined && Number.isFinite(days)
    ? Math.max(BANDIT_HALF_LIFE_MIN_DAYS, Math.min(BANDIT_HALF_LIFE_MAX_DAYS, days))
    : BANDIT_HALF_LIFE_DAYS;

const round4 = (n: number) => Math.round(n * 10_000) / 10_000;

function withBanditDb<T>(dbPath: string | undefined, work: (d: Database) => T): T | undefined {
  return quietly(() => {
    if (!dbPath) {
      const d = store();
      return work(d);
    }
    mkdirSync(dirname(dbPath), { recursive: true });
    const d = new Database(dbPath);
    try {
      d.run(`PRAGMA busy_timeout = ${WAIT_MS}`);
      d.run("PRAGMA journal_mode = WAL");
      d.run("PRAGMA synchronous = NORMAL");
      d.run(JOB_BANDIT_SCHEMA);
      return work(d);
    } finally {
      d.close();
    }
  });
}

/** Pure scorer: exponential half-life decay toward 0.0, hard gain clamp [-0.20, +0.20], and UCB1 bonus. */
export function scoreJobCandidate(
  arm: BanditArm,
  totalPulls: number,
  now = Date.now(),
  opts: BanditScoreOpts = {},
): BanditScoreResult {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const maxGain = opts.maxGain !== undefined && Number.isFinite(opts.maxGain)
    ? Math.max(0, Math.min(BANDIT_MAX_GAIN, opts.maxGain))
    : BANDIT_MAX_GAIN;
  const halfLifeDays = clampHalfLife(opts.halfLifeDays);
  const ucbC = opts.ucbC !== undefined && Number.isFinite(opts.ucbC) ? Math.max(0, opts.ucbC) : BANDIT_UCB_C;
  const latencyBudgetMs = opts.latencyBudgetMs !== undefined && Number.isFinite(opts.latencyBudgetMs) && opts.latencyBudgetMs > 0
    ? opts.latencyBudgetMs
    : BANDIT_LATENCY_BUDGET_MS;

  const safePulls = Number.isFinite(arm.pulls) ? Math.max(0, arm.pulls) : 0;
  const safeTotalPulls = Number.isFinite(totalPulls) ? Math.max(0, totalPulls) : 0;
  const ucbBonus = Math.min(
    maxGain,
    ucbC * Math.sqrt(Math.log(safeTotalPulls + 2) / (safePulls + 1)),
  );

  const safeSuccesses = Number.isFinite(arm.successes) ? Math.max(0, arm.successes) : 0;
  const safeFailures = Number.isFinite(arm.failures) ? Math.max(0, arm.failures) : 0;
  const evidence = safeSuccesses + safeFailures;
  if (safePulls <= 0 || evidence <= 0) {
    return { boundedGain: 0, ucbBonus, decay: 1, successRate: 0.5, latencyPenalty: 0 };
  }

  const safeLastUpdatedMs = Number.isFinite(arm.lastUpdatedMs) ? arm.lastUpdatedMs : safeNow;
  const elapsedDays = Math.max(0, safeNow - safeLastUpdatedMs) / DAY_MS;
  const decay = Math.pow(0.5, elapsedDays / halfLifeDays);
  // Laplace-smoothed rate prevents a single transient error from saturating the clamp.
  const successRate = (safeSuccesses + 1) / (evidence + 2);
  const safeLatencyEmaMs = Number.isFinite(arm.latencyEmaMs) ? arm.latencyEmaMs : 0;
  const latencyRatio = safeLatencyEmaMs > latencyBudgetMs ? (safeLatencyEmaMs - latencyBudgetMs) / latencyBudgetMs : 0;
  const latencyPenalty = Math.min(BANDIT_LATENCY_MAX_PENALTY, latencyRatio * 0.04);
  // Clamp before applying decay so saturated penalties self-heal smoothly toward 0.0 over half-lives.
  const clampedRaw = clampBanditGain((successRate - 0.5) * 0.5 - latencyPenalty, maxGain);
  const boundedGain = clampBanditGain(clampedRaw * decay, maxGain);
  return { boundedGain, ucbBonus, decay, successRate, latencyPenalty };
}

/** Updates decayed/accumulated counts and EMA latency (alpha=0.25) for one (job, model, language, domain) arm. */
export function recordJobOutcome(input: JobOutcomeInput, dbPath?: string): boolean {
  if (!enabled()) return false;
  const now = input.now ?? Date.now();
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const halfLifeDays = clampHalfLife(input.halfLifeDays);
  const safeLatency = Math.max(0, Number.isFinite(input.latencyMs) ? input.latencyMs : 0);
  return withBanditDb(dbPath, (d) => {
    d.transaction(() => {
      const existing = d.query(
        `SELECT pulls, successes, failures, latency_ema_ms, last_updated_ms
         FROM job_bandit
         WHERE job_type = ? AND model_id = ? AND language_bucket = ? AND domain = ?`,
      ).get(input.jobType, input.modelId, input.languageBucket, input.domain) as Omit<BanditRow, "job_type" | "model_id" | "language_bucket" | "domain"> | null;
      const existingLast = existing && Number.isFinite(existing.last_updated_ms) ? existing.last_updated_ms : safeNow;
      const elapsedDays = existing ? Math.max(0, safeNow - existingLast) / DAY_MS : 0;
      const decay = existing ? Math.pow(0.5, elapsedDays / halfLifeDays) : 1;
      const pulls = (existing?.pulls ?? 0) + 1;
      const successes = (existing?.successes ?? 0) * decay + (input.success ? 1 : 0);
      const failures = (existing?.failures ?? 0) * decay + (input.success ? 0 : 1);
      const latencyEmaMs = existing && existing.pulls > 0
        ? existing.latency_ema_ms * (1 - BANDIT_LATENCY_ALPHA) + safeLatency * BANDIT_LATENCY_ALPHA
        : safeLatency;
      const lastUpdatedMs = existing ? Math.max(existingLast, safeNow) : safeNow;
      d.query(
        `INSERT INTO job_bandit (job_type, model_id, language_bucket, domain, pulls, successes, failures, latency_ema_ms, last_updated_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (job_type, model_id, language_bucket, domain) DO UPDATE SET
           pulls = excluded.pulls,
           successes = excluded.successes,
           failures = excluded.failures,
           latency_ema_ms = excluded.latency_ema_ms,
           last_updated_ms = excluded.last_updated_ms`,
      ).run(input.jobType, input.modelId, input.languageBucket, input.domain, pulls, successes, failures, latencyEmaMs, lastUpdatedMs);
    }).immediate();
    return true;
  }) ?? false;
}

/** Selects a candidate using bounded decayed gain + UCB1, with epsilon-greedy probing of the least-recently-probed arm. */
export function selectJobRoute(input: SelectJobRouteInput, dbPath?: string): SelectJobRouteResult {
  if (!input.candidates.length) throw new Error("selectJobRoute requires at least one candidate");
  const now = input.now ?? Date.now();
  const safeNow = Number.isFinite(now) ? now : Date.now();
  if (!enabled()) {
    const scores = input.candidates
      .map((c) => {
        const baseScore = Number.isFinite(c.baseScore) ? c.baseScore : 1;
        return {
          modelId: c.modelId,
          baseScore,
          boundedGain: 0,
          ucbBonus: 0,
          totalScore: Math.max(BANDIT_MIN_SCORE_FLOOR, baseScore),
          pulls: 0,
          latencyEmaMs: 0,
        };
      })
      .sort((a, b) => b.totalScore - a.totalScore || a.modelId.localeCompare(b.modelId));
    return { selected: scores[0]!.modelId, explored: false, scores };
  }

  const rows = withBanditDb(dbPath, (d) =>
    d.query(
      `SELECT job_type, model_id, language_bucket, domain, pulls, successes, failures, latency_ema_ms, last_updated_ms
       FROM job_bandit
       WHERE job_type = ? AND language_bucket = ? AND domain = ?`,
    ).all(input.jobType, input.languageBucket, input.domain) as BanditRow[],
  ) ?? [];
  const byModel = new Map(rows.map((r) => [r.model_id, r]));
  const totalPulls = input.candidates.reduce((sum, c) => sum + (byModel.get(c.modelId)?.pulls ?? 0), 0);

  const ranked = input.candidates
    .map((c) => {
      const baseScore = Number.isFinite(c.baseScore) ? c.baseScore : 1;
      const row = byModel.get(c.modelId);
      const arm: BanditArm = row
        ? {
            pulls: row.pulls,
            successes: row.successes,
            failures: row.failures,
            latencyEmaMs: row.latency_ema_ms,
            lastUpdatedMs: row.last_updated_ms,
          }
        : { pulls: 0, successes: 0, failures: 0, latencyEmaMs: 0, lastUpdatedMs: 0 };
      const s = scoreJobCandidate(arm, totalPulls, safeNow, input.opts);
      const totalScore = Math.max(BANDIT_MIN_SCORE_FLOOR, baseScore + s.boundedGain + s.ucbBonus);
      return {
        lastUpdatedMs: arm.lastUpdatedMs,
        entry: {
          modelId: c.modelId,
          baseScore,
          boundedGain: s.boundedGain,
          ucbBonus: s.ucbBonus,
          totalScore,
          pulls: arm.pulls,
          latencyEmaMs: arm.latencyEmaMs,
        },
      };
    })
    .sort((a, b) => b.entry.totalScore - a.entry.totalScore || a.entry.modelId.localeCompare(b.entry.modelId));

  const eps = input.epsilon !== undefined && Number.isFinite(input.epsilon)
    ? Math.max(0, Math.min(1, input.epsilon))
    : BANDIT_EXPLORATION_EPSILON;
  const roll = (input.rng ?? Math.random)();
  let explored = false;
  let selected = ranked[0]!.entry.modelId;
  if (ranked.length > 1 && roll < eps) {
    explored = true;
    banditExplored++;
    const nonTop = [...ranked.slice(1)].sort(
      (a, b) => a.lastUpdatedMs - b.lastUpdatedMs || a.entry.pulls - b.entry.pulls || a.entry.modelId.localeCompare(b.entry.modelId),
    );
    selected = nonTop[0]!.entry.modelId;
  }

  return { selected, explored, scores: ranked.map((r) => r.entry) };
}

/** Compact (< 500 B) summary for self-learning-state.json. */
export function banditSummary(now = Date.now(), dbPath?: string): BanditSummary {
  const safeNow = Number.isFinite(now) ? now : Date.now();
  const empty: BanditSummary = {
    arms: 0,
    explored: banditExplored,
    clamped: 0,
    minGain: 0,
    maxGain: 0,
    bounds: [-BANDIT_MAX_GAIN, BANDIT_MAX_GAIN],
    epsilon: BANDIT_EXPLORATION_EPSILON,
    halfLifeDays: BANDIT_HALF_LIFE_DAYS,
  };
  if (dbPath && !existsSync(dbPath)) return empty;
  if (!enabled() && !dbPath) return empty;
  const rows = withBanditDb(dbPath, (d) =>
    d.query("SELECT job_type, model_id, language_bucket, domain, pulls, successes, failures, latency_ema_ms, last_updated_ms FROM job_bandit").all() as BanditRow[],
  );
  if (!rows?.length) return empty;

  const sliceTotals = new Map<string, number>();
  for (const r of rows) {
    const key = `${r.job_type}\n${r.language_bucket}\n${r.domain}`;
    sliceTotals.set(key, (sliceTotals.get(key) ?? 0) + r.pulls);
  }
  let clamped = 0;
  let minGain = Infinity;
  let maxGain = -Infinity;
  for (const r of rows) {
    const totalPulls = sliceTotals.get(`${r.job_type}\n${r.language_bucket}\n${r.domain}`) ?? r.pulls;
    const { boundedGain } = scoreJobCandidate(
      {
        pulls: r.pulls,
        successes: r.successes,
        failures: r.failures,
        latencyEmaMs: r.latency_ema_ms,
        lastUpdatedMs: r.last_updated_ms,
      },
      totalPulls,
      safeNow,
    );
    if (Math.abs(boundedGain) >= BANDIT_MAX_GAIN - 1e-4) clamped++;
    if (boundedGain < minGain) minGain = boundedGain;
    if (boundedGain > maxGain) maxGain = boundedGain;
  }
  return {
    arms: rows.length,
    explored: banditExplored,
    clamped,
    minGain: round4(minGain),
    maxGain: round4(maxGain),
    bounds: [-BANDIT_MAX_GAIN, BANDIT_MAX_GAIN],
    epsilon: BANDIT_EXPLORATION_EPSILON,
    halfLifeDays: BANDIT_HALF_LIFE_DAYS,
  };
}
