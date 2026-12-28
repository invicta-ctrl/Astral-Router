import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import worker, { type D1Database, type D1PreparedStatement, type Env } from "./src/index";
import { createWorkerOAuth } from "./src/oauth";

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
        catalog_hash: "cat-hash-1",
        stats: { skills: 1, aas: 1, refs: 1 },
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

test("astral-router-worker OAuth: omits form-action CSP and prevents slow_down stacking", async () => {
  let clock = 1_700_000_000_000;
  let tokenCalls = 0;
  let state: "slow_down" | "ok" = "slow_down";
  const oauth = createWorkerOAuth({
    token: TOKEN,
    publicHost: HOST,
    resourceName: "Astral Router",
    keyPrefix: "astral-router",
    tokenLabel: "ROUTER_TOKEN",
    now: () => clock,
    github: { clientId: "Iv1.test", userId: 777 },
    fetch: async (url) => {
      if (url.includes("/login/device/code")) {
        return Response.json({ device_code: "dev1", user_code: "ROUT-1234", expires_in: 900, interval: 5 });
      }
      if (url.includes("/login/oauth/access_token")) {
        tokenCalls++;
        return state === "slow_down"
          ? Response.json({ error: "slow_down", interval: 10 })
          : Response.json({ access_token: "gho_ok" });
      }
      return Response.json({ id: 777 });
    },
  });

  const redirect = "https://chatgpt.com/connector_platform_oauth_redirect";
  const challenge = createHash("sha256").update("v".repeat(64)).digest("base64url");
  const reg = await (await oauth.handle(new Request(`${ORIGIN}/register`, {
    method: "POST",
    headers: { Host: HOST, "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
  }))!).json() as { client_id: string };
  const base = {
    client_id: reg.client_id,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st1",
  };
  const post = (extra: Record<string, string>) => oauth.handle(new Request(`${ORIGIN}/authorize`, {
    method: "POST",
    headers: { Host: HOST, "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...base, ...extra }).toString(),
  }))!;

  const s1 = await post({ action: "github" });
  expect(s1.headers.get("content-security-policy")).not.toContain("form-action");
  const html1 = await s1.text();
  expect(html1).toContain('data-wait="6"');
  const d1 = /name="device" value="([^"]+)"/.exec(html1)![1]!;

  // Early clicks do not call GitHub
  clock += 2_000;
  expect(await (await post({ action: "check", device: d1 })).text()).toContain("not sent to GitHub");
  expect(tokenCalls).toBe(0);

  // Cooldown elapsed -> slow_down sets 11s cooldown, subsequent early clicks do not hit GitHub
  clock += 4_000;
  const s2 = await post({ action: "check", device: d1 });
  expect(tokenCalls).toBe(1);
  const html2 = await s2.text();
  expect(html2).toContain('data-wait="11"');
  const d2 = /name="device" value="([^"]+)"/.exec(html2)![1]!;
  clock += 5_000;
  await post({ action: "check", device: d2 });
  expect(tokenCalls).toBe(1);

  // After 11s -> approves with 303 redirect to ChatGPT
  state = "ok";
  clock += 6_000;
  const ok = await post({ action: "check", device: d2 });
  expect(ok.status).toBe(303);
  expect(ok.headers.get("location")).toContain(redirect);
});

test("astral-router-worker D1 row-budget guard: zero UNINDEXED FTS5 deletes and zero COUNT(*) on /health", async () => {
  const src = readFileSync(join(import.meta.dir, "src", "index.ts"), "utf8");
  expect(src).not.toMatch(/DELETE\s+FROM\s+\w+_fts\s+WHERE\s+(?!rowid\b)/i);
  const healthBlock = src.slice(src.indexOf('pathname === "/health"'), src.indexOf("const oauthResp"));
  expect(healthBlock).not.toMatch(/SELECT\s+COUNT\(\*\)/i);

  let queries = 0;
  const base = makeMemoryD1();
  const countedDb: D1Database = {
    prepare: (q: string) => {
      const stmt = base.prepare(q);
      const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...v: unknown[]) => wrapStmt(s.bind(...v)),
        first: async <T,>() => { queries++; return s.first<T>(); },
        all: async <T,>() => { queries++; return s.all<T>(); },
        run: async () => { queries++; return s.run(); },
      });
      return wrapStmt(stmt);
    },
    batch: async (stmts) => { queries += stmts.length; return base.batch(stmts); },
  };
  const env: Env = { DB: countedDb, ROUTER_TOKEN: TOKEN, ROUTER_PUBLIC_HOST: HOST };
  await worker.fetch(new Request(`${ORIGIN}/health`), env);
  const afterCold = queries;
  await worker.fetch(new Request(`${ORIGIN}/health`), env);
  expect(queries).toBe(afterCold); // Warm /health must execute 0 D1 queries
});
