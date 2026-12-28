// Bidirectional sync between local Astral Router (skills/AAS/refs/memory.db) and Cloudflare Worker (D1).
// Usage: bun scripts/sync-cloud.ts [--dry-run] [--skip-aas]
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { aas, readRef, readSkill, refs, skills } from "../src/catalog";
import { recordRead, recordRoute } from "../src/learn";

const REPO = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const SKIP_AAS = args.includes("--skip-aas");

function loadEnv(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(filePath)) return out;
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#")) out[m[1]!] = m[2]!.replace(/^["']|["']$/g, "");
  }
  return out;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function stripHeader(raw: string): string {
  const nl = raw.indexOf("\n");
  return raw.startsWith("<!-- SKILL_ROOT:") && nl >= 0 ? raw.slice(nl + 1) : raw;
}

async function main() {
  const envFile = loadEnv(join(REPO, ".env"));
  const token = process.env.ASTRAL_ROUTER_TOKEN || envFile.ASTRAL_ROUTER_TOKEN || "";
  const baseUrl = (
    process.env.ASTRAL_ROUTER_CLOUD_URL
    || envFile.ASTRAL_ROUTER_CLOUD_URL
    || (envFile.ASTRAL_ROUTER_PUBLIC_HOST ? `https://${envFile.ASTRAL_ROUTER_PUBLIC_HOST}` : "")
  ).replace(/\/+$/, "");
  if (!baseUrl) {
    console.error("sync-cloud: set ASTRAL_ROUTER_CLOUD_URL or ASTRAL_ROUTER_PUBLIC_HOST in router/.env");
    process.exit(1);
  }

  if (token.length < 32) {
    console.error("sync-cloud: ASTRAL_ROUTER_TOKEN missing or < 32 chars");
    process.exit(1);
  }
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  // 1. Pull remote learning events into local SQLite memory.db
  let pulledCount = 0;
  try {
    const evResp = await fetch(`${baseUrl}/api/sync/events`, { headers, signal: AbortSignal.timeout(15_000) });
    if (evResp.ok) {
      const { events = [] } = (await evResp.json()) as {
        events: Array<{ id: number; kind: string; project: string; words: string; skills: string; at: number }>;
      };
      const ackIds: number[] = [];
      for (const e of events) {
        if (!DRY_RUN) {
          const proj = e.project ? { slug: e.project, stack: [] } : undefined;
          if (e.kind === "route") {
            recordRoute(e.words ? e.words.split(" ") : [], proj, e.skills ? e.skills.split("\n") : [], "tool", e.at);
          } else if (e.kind === "read" && e.skills) {
            recordRead(e.skills, proj, [], e.at);
          }
        }
        ackIds.push(e.id);
      }
      pulledCount = ackIds.length;
      if (!DRY_RUN && ackIds.length) {
        await fetch(`${baseUrl}/api/sync/events/ack`, {
          method: "POST",
          headers,
          body: JSON.stringify({ ids: ackIds }),
          signal: AbortSignal.timeout(15_000),
        });
      }
    }
  } catch (err) {
    console.error(`sync-cloud: pull events failed: ${(err as Error).message}`);
  }

  // 2. Build local catalog hash first (zero D1 reads) and short-circuit via 1-row /api/sync/state
  const localSkills: Array<{
    slug: string; source: string; description: string; lines: number;
    preferred: boolean; explicit: boolean; content: string; sha256: string;
  }> = [];
  for (const s of skills.values()) {
    try {
      const content = stripHeader(readSkill(s.slug));
      const hash = sha256(`${s.source}\n${s.description}\n${s.preferred}\n${s.explicit}\n${content}`);
      localSkills.push({
        slug: s.slug, source: s.source, description: s.description, lines: s.lines,
        preferred: s.preferred, explicit: s.explicit, content, sha256: hash,
      });
    } catch { /* skip unreadable */ }
  }

  const localRefs: Array<{ id: string; content: string; sha256: string }> = [];
  for (const id of refs.keys()) {
    try {
      const content = readRef(id);
      localRefs.push({ id, content, sha256: sha256(content) });
    } catch { /* skip */ }
  }

  const localAas: Array<{ id: string; name: string; description: string; category: string; content: string; sha256: string }> = [];
  if (!SKIP_AAS) {
    for (const e of aas.values()) {
      try {
        const content = stripHeader(readSkill(`aas/${e.id}`));
        const body = content.length > 65_536 ? content.slice(0, 65_536) : content;
        const hash = sha256(`${e.name}\n${e.description}\n${e.category}\n${body}`);
        localAas.push({ id: e.id, name: e.name ?? e.id, description: e.description ?? "", category: e.category ?? "", content: body, sha256: hash });
      } catch { /* skip */ }
    }
  }

  const catalogHash = sha256(
    [
      ...localSkills.map((s) => `s:${s.slug}:${s.sha256}`).sort(),
      ...localRefs.map((r) => `r:${r.id}:${r.sha256}`).sort(),
      ...localAas.map((a) => `a:${a.id}:${a.sha256}`).sort(),
    ].join("\n"),
  );
  const stats = { skills: localSkills.length, aas: localAas.length, refs: localRefs.length };

  const stateResp = await fetch(`${baseUrl}/api/sync/state`, { headers, signal: AbortSignal.timeout(15_000) });
  if (stateResp.ok) {
    const state = (await stateResp.json()) as { catalog_hash?: string };
    if (state.catalog_hash === catalogHash) {
      console.log(JSON.stringify({
        ok: true,
        dry_run: DRY_RUN,
        skipped_unchanged: true,
        pulled_events: pulledCount,
        pending_push: { skills: 0, refs: 0, aas: 0 },
        pushed: { skills: 0, refs: 0, aas: 0 },
      }, null, 2));
      return;
    }
  }

  // 3. Only fetch full manifest when catalog_hash changed
  const manResp = await fetch(`${baseUrl}/api/sync/manifest`, { headers, signal: AbortSignal.timeout(20_000) });
  if (!manResp.ok) {
    console.error(`sync-cloud: manifest failed HTTP ${manResp.status}`);
    process.exit(1);
  }
  const remote = (await manResp.json()) as {
    skills: Record<string, string>;
    aas: Record<string, string>;
    refs: Record<string, string>;
  };

  const skillsToPush = localSkills.filter((s) => remote.skills[s.slug] !== s.sha256);
  const refsToPush = localRefs.filter((r) => remote.refs[r.id] !== r.sha256);
  const aasToPush = localAas.filter((a) => remote.aas[a.id] !== a.sha256);

  let pushedSkills = 0, pushedRefs = 0, pushedAas = 0;
  if (!DRY_RUN) {
    const pushBatch = async (payload: object) => {
      const r = await fetch(`${baseUrl}/api/sync/upsert`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(30_000),
      });
      if (!r.ok) throw new Error(`upsert HTTP ${r.status}: ${await r.text()}`);
    };
    for (let i = 0; i < skillsToPush.length; i += 25) {
      const batch = skillsToPush.slice(i, i + 25);
      await pushBatch({ skills: batch });
      pushedSkills += batch.length;
    }
    for (const ref of refsToPush) {
      await pushBatch({ refs: [ref] });
      pushedRefs++;
    }
    for (let i = 0; i < aasToPush.length; i += 25) {
      const batch = aasToPush.slice(i, i + 25);
      await pushBatch({ aas: batch });
      pushedAas += batch.length;
    }
    const stateSave = await fetch(`${baseUrl}/api/sync/state`, {
      method: "POST",
      headers,
      body: JSON.stringify({ catalog_hash: catalogHash, stats }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!stateSave.ok) throw new Error(`state update HTTP ${stateSave.status}: ${await stateSave.text()}`);
  }

  console.log(JSON.stringify({
    ok: true,
    dry_run: DRY_RUN,
    pulled_events: pulledCount,
    pending_push: { skills: skillsToPush.length, refs: refsToPush.length, aas: aasToPush.length },
    pushed: { skills: pushedSkills, refs: pushedRefs, aas: pushedAas },
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
