import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker, { type D1Database, type D1PreparedStatement, type Env } from "./src/index";

function makeMemoryD1(): D1Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(readFileSync(join(import.meta.dir, "schema.sql"), "utf8"));

  const wrap = (sql: string, params: unknown[] = []): D1PreparedStatement => ({
    bind: (...vals: unknown[]) => wrap(sql, vals),
    first: async <T,>() => (sqlite.query(sql).get(...(params as any[])) as T | null) ?? null,
    all: async <T,>() => ({ results: sqlite.query(sql).all(...(params as any[])) as T[], success: true }),
    run: async () => {
      sqlite.query(sql).run(...(params as any[]));
      return { results: [], success: true };
    },
  });

  return {
    prepare: (q: string) => wrap(q),
    batch: async (stmts: D1PreparedStatement[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out as any;
    },
  };
}

const TOKEN = "0123456789abcdef0123456789abcdef";

const HOST = "astral-router.example.test";
const ORIGIN = `https://${HOST}`;

test("astral-router-worker: sync upsert, MCP handshake, auto-inline route_task, AAS fallback, and event pull/ack", async () => {
  const env: Env = { DB: makeMemoryD1(), ROUTER_TOKEN: TOKEN, ROUTER_PUBLIC_HOST: HOST };
  const auth = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", Host: HOST };

  // 1. CORS preflight & auth guard
  const opt = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: "OPTIONS" }), env);
  expect(opt.status).toBe(204);
  const unauth = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST" }), env);
  expect(unauth.status).toBe(401);

  // 2. Push skills + AAS + ref via Sync API
  const up = await worker.fetch(
    new Request(`${ORIGIN}/api/sync/upsert`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        skills: [
          {
            slug: "security-review",
            source: "ecc",
            description: "Security review checklist for secrets, tokens, auth, and hardening",
            lines: 20,
            preferred: 1,
            explicit: 0,
            content: "# Security Review\nCheck secrets and auth boundaries.",
            sha256: "h1",
          },
        ],
        aas: [
          {
            id: "affectui",
            name: "affectui",
            description: "Affective UI toolkit for emotion-aware web widgets",
            category: "ui",
            content: "# AffectUI\nUse affective tokens cleanly.",
            sha256: "a1",
          },
        ],
        refs: [{ id: "python", content: "Python cheat sheet: pytest fixtures", sha256: "r1" }],
      }),
    }),
    env,
  );
  expect(up.status).toBe(200);

  // 3. Health reports synced counts
  const health = await (await worker.fetch(new Request(`${ORIGIN}/health`), env)).json() as any;
  expect(health).toMatchObject({ status: "ok", name: "astral-router", skills: 1, aas: 1 });

  // 4. MCP initialize, ping, resources/list, prompts/list, unknown method -> -32601
  const rpc = async (method: string, params: object = {}) =>
    (await (await worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
      env,
    )).json()) as any;

  expect((await rpc("initialize")).result.instructions).toContain("MANDATORY SKILL EXECUTION PROTOCOL");
  expect((await rpc("ping")).result).toEqual({});
  expect((await rpc("resources/list")).result).toEqual({ resources: [] });
  expect((await rpc("prompts/list")).result).toEqual({ prompts: [] });
  expect((await rpc("unknown/method")).error.code).toBe(-32601);

  // 5. route_task auto-inlines primary skill + AAS fallback works
  const routed = await rpc("tools/call", { name: "route_task", arguments: { task: "fix security token leak" } });
  const text: string = routed.result.content[0].text;
  expect(text).toContain("auto_loaded: security-review");
  expect(text).toContain("## ACTIVE SKILL (AUTO-LOADED — MANDATORY, FOLLOW NOW): security-review");
  expect(text).toContain("Check secrets and auth boundaries.");

  const niche = await rpc("tools/call", { name: "route_task", arguments: { task: "affectui" } });
  expect(niche.result.content[0].text).toContain("auto_loaded: aas/affectui");

  // 6. Pull + ACK cloud learning events back to PC
  const ev = await (await worker.fetch(new Request(`${ORIGIN}/api/sync/events`, { headers: auth }), env)).json() as any;
  expect(ev.events.length).toBe(2);
  const ack = await worker.fetch(
    new Request(`${ORIGIN}/api/sync/events/ack`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ids: ev.events.map((e: any) => e.id) }),
    }),
    env,
  );
  expect(ack.status).toBe(200);
  const evAfter = await (await worker.fetch(new Request(`${ORIGIN}/api/sync/events`, { headers: auth }), env)).json() as any;
  expect(evAfter.events.length).toBe(0);
});
