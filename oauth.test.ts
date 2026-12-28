import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { createOAuth } from "./oauth";

const TOKEN = randomBytes(32).toString("hex");
const HOST = "quick-test-name.trycloudflare.com";
const ORIGIN = `https://${HOST}`;
const RESOURCE = `${ORIGIN}/mcp`;
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const GOOGLE = "https://oauth-redirect.googleusercontent.com/r/my-project-1";
const VERIFIER = randomBytes(32).toString("base64url");
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

let clock = Date.now();
const oauth = createOAuth({ token: TOKEN, port: 8787, publicHost: "mcp.example.test", now: () => clock });

type Fields = Record<string, string>;
function request(path: string, init: { method?: string; body?: string; headers?: Fields } = {}, host = HOST) {
  return new Request(`http://${host}${path}`, { ...init, headers: { host, ...init.headers } });
}
const call = async (path: string, init?: Parameters<typeof request>[1], host?: string) =>
  (await oauth.handle(request(path, init, host)))!;
const form = (path: string, fields: Fields, headers: Fields = {}) =>
  call(path, { method: "POST", body: new URLSearchParams(fields).toString(), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } });
const body = async (response: Response | Promise<Response>) => (await (await response).json()) as any;
const register = (meta: object) => call("/register", { method: "POST", body: JSON.stringify(meta) });
const mcp = (bearer: string, host = HOST) =>
  oauth.guard(request("/mcp", { method: "POST", headers: bearer ? { authorization: `Bearer ${bearer}` } : {} }, host));

const authParams = (clientId: string, redirect = CLAUDE): Fields => ({
  client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: CHALLENGE,
  code_challenge_method: "S256", state: "st&ate", resource: RESOURCE,
});
const authorizeUrl = (params: Fields) => `/authorize?${new URLSearchParams(params)}`;

async function client(method?: string, name = "Claude") {
  return body(register({ redirect_uris: [CLAUDE], client_name: name, token_endpoint_auth_method: method }));
}

async function approve(clientId: string) {
  const response = await form("/authorize", { ...authParams(clientId), key: TOKEN, action: "approve" });
  expect(response.status).toBe(303);
  const location = new URL(response.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(CLAUDE);
  expect(location.searchParams.get("state")).toBe("st&ate");
  return location.searchParams.get("code")!;
}

const codeGrant = (clientId: string, code: string, extra: Fields = {}): Fields => ({
  grant_type: "authorization_code", client_id: clientId, code, redirect_uri: CLAUDE, code_verifier: VERIFIER, ...extra,
});
const basic = (id: string, secret: string) =>
  ({ authorization: `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}` });

test("discovery documents", async () => {
  const as = await body(call("/.well-known/oauth-authorization-server"));
  expect(as).toEqual({
    issuer: ORIGIN,
    authorization_endpoint: `${ORIGIN}/authorize`,
    token_endpoint: `${ORIGIN}/token`,
    registration_endpoint: `${ORIGIN}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  });
  for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
    expect(await body(call(path))).toEqual({ resource: RESOURCE, authorization_servers: [ORIGIN], resource_name: "Astral Router" });
  }
  for (const host of ["127.0.0.1:8787", "localhost:8787"]) {
    expect((await body(call("/.well-known/oauth-authorization-server", {}, host))).issuer).toBe(`http://${host}`);
  }
  expect((await body(call("/.well-known/oauth-authorization-server", {}, "mcp.example.test"))).issuer).toBe("https://mcp.example.test");
  expect(oauth.handle(request("/health"))).toBeUndefined();
});

test("unknown Host gets 404 and a bare challenge; wrong methods get 405", async () => {
  for (const host of ["evil.example", "a.b.trycloudflare.com", "trycloudflare.com", "127.0.0.1:1", `${HOST}.evil.example`]) {
    for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/authorize", "/token", "/register"]) {
      expect((await call(path, { headers: { "x-forwarded-host": HOST } }, host)).status).toBe(404);
    }
    expect(mcp("", host)!.headers.get("www-authenticate")).toBe("Bearer");
  }
  for (const [path, method, allow] of [["/token", "GET", "POST"], ["/register", "GET", "POST"], ["/authorize", "PUT", "GET, POST"]]) {
    const response = await call(path!, { method });
    expect([response.status, response.headers.get("allow")]).toEqual([405, allow!]);
  }
  expect((await call("/.well-known/oauth-authorization-server", { method: "POST" })).status).toBe(405);
});

test("registration keeps only allowlisted redirect URIs", async () => {
  for (const uri of [
    "https://evil.example/cb", "http://claude.ai/api/mcp/auth_callback", `${CLAUDE}?x=1`, `${CLAUDE}/`, `${GOOGLE}#f`,
    "https://oauth-redirect.googleusercontent.com.evil.example/r/x", "https://u@oauth-redirect.googleusercontent.com/r/x",
    "https://oauth-redirect.googleusercontent.com:444/r/x", "https://oauth-redirect.googleusercontent.com/r/..",
    "https://oauth-redirect.googleusercontent.com/r/.", "https://oauth-redirect.googleusercontent.com/r/a%2Fb",
    "https://oauth-redirect.googleusercontent.com/r/a/b", "https://oauth-redirect.googleusercontent.com/x/a",
  ]) {
    const response = await register({ redirect_uris: [uri] });
    expect([uri, response.status, (await body(response)).error]).toEqual([uri, 400, "invalid_redirect_uri"]);
  }
  const uris = [GOOGLE, "https://oauth-redirect-sandbox.googleusercontent.com/a/p", "https://oauth-redirect-test.googleusercontent.com/r/p"];
  const ok = await register({ redirect_uris: ["https://evil.example/cb", ...uris], client_name: "n".repeat(200) });
  expect(ok.status).toBe(201);
  const registered = await body(ok);
  expect(registered.redirect_uris).toEqual(uris);
  expect(registered.token_endpoint_auth_method).toBe("client_secret_basic");
  expect(registered.client_secret_expires_at).toBe(0);
  expect(registered.client_name.length).toBe(80);
  expect((await client("none")).client_secret).toBeUndefined();
  expect((await body(register({ redirect_uris: [CLAUDE], token_endpoint_auth_method: "private_key_jwt" }))).error).toBe("invalid_client_metadata");
  expect((await register({ redirect_uris: [CLAUDE], pad: "x".repeat(17000) })).status).toBe(413);
});

test("/authorize never redirects for a bad client or redirect URI, and escapes the client name", async () => {
  const { client_id } = await client("none", "<script>alert(1)</script>");
  for (const params of [authParams(client_id, GOOGLE), authParams(`${client_id}x`), authParams("nope")]) {
    for (const response of [await call(authorizeUrl(params)), await form("/authorize", { ...params, key: TOKEN, action: "approve" })]) {
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    }
  }
  const response = await call(authorizeUrl(authParams(client_id)));
  expect(response.status).toBe(200);
  const csp = response.headers.get("content-security-policy")!;
  expect(csp).toContain("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'sha256-");
  expect(csp).not.toContain("form-action");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  const html = await response.text();
  expect(html).not.toContain("<script");
  expect(html).toContain("&#60;script&#62;alert(1)&#60;/script&#62;");
  expect(html).toContain("claude.ai");
  expect(html).toContain("<title>Astral Router sign-in</title>");
  expect(html).toContain("<h1>Connect to Astral Router</h1>");
  expect(html).not.toContain(TOKEN);
  const style = /<style>(.*)<\/style>/.exec(html)![1]!;
  expect(csp).toContain(`'sha256-${createHash("sha256").update(style).digest("base64")}'`);
});

test("missing or bad PKCE and other request errors redirect with state; deny and wrong key issue nothing", async () => {
  const { client_id } = await client("none");
  const good = authParams(client_id);
  const { code_challenge: _, ...noChallenge } = good;
  const cases: [Fields, string][] = [
    [noChallenge, "invalid_request"],
    [{ ...good, code_challenge_method: "plain" }, "invalid_request"],
    [{ ...good, code_challenge: "short" }, "invalid_request"],
    [{ ...good, response_type: "token" }, "unsupported_response_type"],
    [{ ...good, resource: "https://other.example/mcp" }, "invalid_target"],
  ];
  for (const [params, error] of cases) {
    for (const response of [await call(authorizeUrl(params)), await form("/authorize", { ...params, key: TOKEN, action: "approve" })]) {
      const location = new URL(response.headers.get("location")!);
      expect([location.searchParams.get("error"), location.searchParams.get("state"), location.searchParams.get("code")])
        .toEqual([error, "st&ate", null]);
    }
  }
  const denied = await form("/authorize", { ...good, action: "deny" });
  expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  const wrong = await form("/authorize", { ...good, key: "wrong-key-value", action: "approve" });
  expect(wrong.status).toBe(401);
  expect(wrong.headers.get("location")).toBeNull();
  expect(await wrong.text()).not.toContain("wrong-key-value");
});

test("public client: full flow, PKCE, code reuse, refresh, and token kinds never cross", async () => {
  const { client_id } = await client("none");
  const code = await approve(client_id);
  for (const extra of [
    { code_verifier: `${VERIFIER.slice(1)}A` }, { code_verifier: "" }, { redirect_uri: GOOGLE },
    { resource: "https://other.example/mcp" }, { code: `${code.slice(0, -2)}${code.endsWith("AA") ? "BB" : "AA"}` },
  ]) {
    const response = await form("/token", codeGrant(client_id, code, extra as Fields));
    expect([response.status, (await body(response)).error]).toEqual([400, "invalid_grant"]);
  }
  const issued = await form("/token", codeGrant(client_id, code, { resource: RESOURCE }));
  expect(issued.headers.get("cache-control")).toBe("no-store");
  const tokens = await body(issued);
  expect([tokens.token_type, tokens.expires_in]).toEqual(["Bearer", 3600]);
  expect((await body(form("/token", codeGrant(client_id, code)))).error).toBe("invalid_grant");

  expect(mcp(tokens.access_token)).toBeUndefined();
  expect(mcp(tokens.access_token, "another-name.trycloudflare.com")!.status).toBe(401);
  expect(mcp(tokens.access_token, "evil.example")!.status).toBe(401);
  const unused = await approve(client_id);
  for (const value of [tokens.refresh_token, unused, client_id, `${tokens.access_token}x`]) {
    const denied = mcp(value)!;
    expect(denied.status).toBe(401);
    expect(denied.headers.get("www-authenticate"))
      .toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`);
  }
  expect(mcp("")!.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  const [payload, signature] = tokens.access_token.split(".");
  const forged = Buffer.from(JSON.stringify({ t: "access", aud: RESOURCE, exp: 9e9 })).toString("base64url");
  expect(mcp(`${forged}.${signature}`)!.status).toBe(401);
  expect(mcp(`${payload}.${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`)!.status).toBe(401);
  const other = createOAuth({ token: randomBytes(32).toString("hex"), port: 8787, now: () => clock });
  expect(other.guard(request("/mcp", { headers: { authorization: `Bearer ${tokens.access_token}` } }))!.status).toBe(401);

  const refresh = { grant_type: "refresh_token", client_id, refresh_token: tokens.refresh_token };
  const renewed = await body(form("/token", refresh));
  expect(renewed.refresh_token).toBe(tokens.refresh_token);
  expect(mcp(renewed.access_token)).toBeUndefined();
  const someoneElse = await client("none", "Other");
  expect((await body(form("/token", { ...refresh, client_id: someoneElse.client_id }))).error).toBe("invalid_grant");
  expect((await body(form("/token", { ...refresh, refresh_token: tokens.access_token }))).error).toBe("invalid_grant");
  expect((await body(form("/token", { ...refresh, resource: "https://other.example/mcp" }))).error).toBe("invalid_grant");
  expect((await body(form("/token", { ...refresh, grant_type: "password" }))).error).toBe("unsupported_grant_type");
  expect((await body(form("/token", { client_id }))).error).toBe("invalid_request");

  clock += 3601_000;
  expect(mcp(tokens.access_token)!.status).toBe(401);
  expect(mcp((await body(form("/token", refresh))).access_token)).toBeUndefined();
  clock += 90 * 86400_000;
  expect((await body(form("/token", refresh))).error).toBe("invalid_grant");
});

test("an authorization code expires after 60 seconds", async () => {
  const { client_id } = await client("none");
  const code = await approve(client_id);
  clock += 61_000;
  expect((await body(form("/token", codeGrant(client_id, code)))).error).toBe("invalid_grant");
});

test("client_secret clients: full flow with basic and post, each only by its registered method", async () => {
  for (const method of ["client_secret_basic", "client_secret_post"] as const) {
    const { client_id, client_secret } = await client(method);
    const grant = codeGrant(client_id, await approve(client_id));
    const post = method === "client_secret_post";
    const rejected: [Fields, Fields][] = [
      [grant, {}],
      [{ ...grant, client_secret: "wrong" }, {}],
      [grant, basic(client_id, "wrong")],
      post ? [grant, basic(client_id, client_secret)] : [{ ...grant, client_secret }, {}],
    ];
    for (const [fields, headers] of rejected) {
      const response = await form("/token", fields, headers);
      expect([response.status, (await body(response)).error]).toEqual([401, "invalid_client"]);
    }
    const response = post ? await form("/token", { ...grant, client_secret }) : await form("/token", grant, basic(client_id, client_secret));
    expect(response.status).toBe(200);
    expect(mcp((await body(response)).access_token)).toBeUndefined();
  }
});

test("the static token still works, on any host", () => {
  for (const host of [HOST, "127.0.0.1:8787", "evil.example"]) expect(mcp(TOKEN, host)).toBeUndefined();
  expect(mcp(`${TOKEN}x`)!.status).toBe(401);
});

// ---- GitHub mode, against a fake GitHub ----
const OWNER = 4242;
const APP = "Iv1.testclient123";
const DEVICE_CODE = "device-code-never-in-a-page";
const GH_TOKEN = "gho_never-in-a-page";
const DEVICE_URL = "https://github.com/login/device/code";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const USER_URL = "https://api.github.com/user";

function githubMode() {
  const calls: { url: string; init: RequestInit }[] = [];
  const replies: Record<string, unknown> = {
    [DEVICE_URL]: {
      device_code: DEVICE_CODE, user_code: "WDJB-MJHT", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5,
    },
    [TOKEN_URL]: { access_token: GH_TOKEN, token_type: "bearer" },
    [USER_URL]: { id: OWNER, login: "someone" },
  };
  const server = createOAuth({
    token: TOKEN, port: 8787, publicHost: "mcp.example.test", now: () => clock, github: { clientId: APP, userId: OWNER },
    fetch: async (url, init) => {
      calls.push({ url, init });
      const reply = replies[url];
      if (reply instanceof Error) throw reply;
      return reply instanceof Response ? reply.clone() : Response.json(reply);
    },
  });
  /** Every answer is checked: the two GitHub credentials never leave the server. */
  async function send(path: string, init: Parameters<typeof request>[1] = {}, host = HOST) {
    const response = (await server.handle(request(path, init, host)))!;
    const html = await response.text();
    const everything = html + JSON.stringify([...response.headers]);
    expect(everything).not.toContain(DEVICE_CODE);
    expect(everything).not.toContain(GH_TOKEN);
    const location = response.headers.get("location");
    return {
      status: response.status, headers: response.headers, html,
      to: location ? new URL(location).searchParams : undefined,
      device: /name="device" value="([^"]+)"/.exec(html)?.[1] ?? "",
    };
  }
  const post = (fields: Fields, host?: string) => send("/authorize", { method: "POST", body: new URLSearchParams(fields).toString() }, host);
  const start = (params: Fields) => post({ ...params, action: "github" });
  const check = (params: Fields, device: string, host?: string) => post({ ...params, device, action: "check" }, host);
  return { calls, replies, send, post, start, check };
}

test("GitHub mode: full flow for a public client, pending first, then success", async () => {
  const gh = githubMode();
  const { client_id } = await client("none");
  const params = authParams(client_id);

  const first = await gh.send(authorizeUrl(params));
  expect(first.status).toBe(200);
  for (const text of ["Continue with GitHub", "Deny", "Claude", "claude.ai", "Approve only if you started this connection yourself just now"]) {
    expect(first.html).toContain(text);
  }
  expect(first.html).not.toContain('name="key"');
  expect(first.html).not.toContain('type="password"');
  expect(gh.calls).toHaveLength(0);

  const code = await gh.start(params);
  expect(code.status).toBe(200);
  expect(code.html).toContain('<p class="code">WDJB-MJHT</p>');
  expect(code.html).toContain('<a href="https://github.com/login/device" target="_blank" rel="noreferrer noopener">');
  expect(code.html).toContain("Never enter a code that someone sent you.");
  expect(code.html).toContain("I have entered the code");
  expect(code.html).not.toContain("<script");
  const style = /<style>(.*)<\/style>/.exec(code.html)![1]!;
  expect(code.headers.get("content-security-policy")).toContain(`'sha256-${createHash("sha256").update(style).digest("base64")}'`);
  expect(code.headers.get("cache-control")).toBe("no-store");
  const raw = Buffer.from(code.device, "base64url").toString("latin1");
  expect(raw).not.toContain(DEVICE_CODE);
  expect(raw).not.toContain("WDJB-MJHT");

  // Clicking before the 6s initial cooldown MUST NOT call GitHub (prevents slow_down stacking).
  const tooEarly = await gh.check(params, code.device);
  expect(tooEarly.status).toBe(200);
  expect(tooEarly.html).toContain("not sent to GitHub");
  expect(gh.calls).toHaveLength(1);

  clock += 6_000;
  gh.replies[TOKEN_URL] = { error: "authorization_pending" };
  const pending = await gh.check(params, code.device);
  expect(pending.status).toBe(200);
  expect(pending.html).toContain("GitHub has not confirmed yet.");
  expect(pending.html).toContain("WDJB-MJHT");

  clock += 6_000;
  gh.replies[TOKEN_URL] = { error: "slow_down", interval: 10 };
  const slowed = await gh.check(params, pending.device);
  expect(slowed.status).toBe(200);
  expect(slowed.html).toContain("GitHub asked to slow down");

  // Early retry during slow_down cooldown does not hit GitHub or stack the timer.
  clock += 5_000;
  const held = await gh.check(params, slowed.device);
  expect(held.html).toContain("not sent to GitHub");
  expect(gh.calls).toHaveLength(3);

  clock += 6_000;
  gh.replies[TOKEN_URL] = { access_token: GH_TOKEN };
  const done = await gh.check(params, slowed.device);
  expect([done.status, done.to!.get("state")]).toEqual([303, "st&ate"]);
  const tokens = await body(form("/token", codeGrant(client_id, done.to!.get("code")!)));
  expect(mcp(tokens.access_token)).toBeUndefined();

  expect(gh.calls.map((c) => c.url)).toEqual([DEVICE_URL, TOKEN_URL, TOKEN_URL, TOKEN_URL, USER_URL]);
  const sent = gh.calls.map((c) => [c.init.method, c.init.headers, c.init.body && String(c.init.body)]);
  const headers = { Accept: "application/json", "User-Agent": "astral-router" };
  const poll = String(new URLSearchParams({ client_id: APP, device_code: DEVICE_CODE, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }));
  // Nothing else is sent: no scope, no client secret, nothing about the owner.
  expect(sent[0]).toEqual(["POST", headers, `client_id=${APP}`]);
  expect(sent[1]).toEqual(["POST", headers, poll]);
  expect(sent[4]).toEqual([undefined, { ...headers, Authorization: `Bearer ${GH_TOKEN}` }, undefined]);
  for (const { init } of gh.calls) {
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  }
});

test("GitHub mode: another account, a refusal and an expired code issue nothing", async () => {
  const gh = githubMode();
  const { client_id } = await client("none");
  const params = authParams(client_id);
  const { device } = await gh.start(params);
  clock += 6_000;

  gh.replies[USER_URL] = { id: 99999, login: "intruder" };
  const other = await gh.check(params, device);
  expect([other.status, other.to]).toEqual([403, undefined]);
  expect(other.html).toContain("This GitHub account is not allowed");
  expect(other.html).not.toContain("intruder");
  expect(other.html).not.toContain("99999");

  gh.replies[TOKEN_URL] = { error: "access_denied" };
  const denied = await gh.check(params, device);
  expect([denied.status, denied.to!.get("error"), denied.to!.get("state"), denied.to!.get("code")]).toEqual([303, "access_denied", "st&ate", null]);

  for (const error of ["expired_token", "incorrect_device_code"]) {
    gh.replies[TOKEN_URL] = { error };
    const expired = await gh.check(params, device);
    expect([expired.status, expired.to]).toEqual([400, undefined]);
    expect(expired.html).toContain("Please start again.");
  }
});

test("GitHub mode: the encrypted value cannot be altered, moved or used late", async () => {
  const gh = githubMode();
  const { client_id } = await body(register({ redirect_uris: [CLAUDE, GOOGLE], token_endpoint_auth_method: "none" }));
  const other = await client("none", "Other");
  const params = authParams(client_id);
  const { device } = await gh.start(params);
  const altered = device.slice(0, 30) + (device[30] === "A" ? "B" : "A") + device.slice(31);
  const attempts: [Fields, string, string?][] = [
    [params, altered], [params, device.slice(0, -8)], [params, ""], [params, "AAAA"],
    [authParams(other.client_id), device],
    [authParams(client_id, GOOGLE), device],
    [{ ...params, code_challenge: "A".repeat(43) }, device],
    [{ ...params, state: "another" }, device],
    [{ ...params, resource: "https://mcp.example.test/mcp" }, device, "mcp.example.test"],
  ];
  for (const [fields, value, host] of attempts) {
    const response = await gh.check(fields, value, host);
    expect([response.status, response.to]).toEqual([400, undefined]);
    expect(response.html).toContain("Please start again.");
  }
  // base64 decoding skips stray characters, so what is echoed back must be escaped.
  clock += 6_000;
  gh.replies[TOKEN_URL] = { error: "authorization_pending" };
  expect((await gh.check(params, `${device}"><!`)).html).not.toContain('"><!');
  expect(gh.calls).toHaveLength(2);

  clock += 593_000;
  expect((await gh.check(params, device)).status).toBe(200);
  clock += 2_000;
  expect((await gh.check(params, device)).status).toBe(400);
  gh.replies[DEVICE_URL] = { device_code: DEVICE_CODE, user_code: "ABCD-1234", expires_in: 30 };
  const short = await gh.start(params);
  clock += 31_000;
  expect((await gh.check(params, short.device)).status).toBe(400);
});

test("GitHub mode: a posted key never approves, deny works at every step, request checks come first", async () => {
  const gh = githubMode();
  const { client_id } = await client("none");
  const params = authParams(client_id);
  for (const fields of [{ key: TOKEN, action: "approve" }, { key: TOKEN }, { key: TOKEN, action: "deny" }, { action: "deny" }]) {
    const response = await gh.post({ ...params, ...fields });
    expect([response.to!.get("error"), response.to!.get("code")]).toEqual(["access_denied", null]);
  }
  expect((await gh.post({ ...params, key: TOKEN, action: "check" })).status).toBe(400);
  expect((await gh.post({ ...params, code_challenge: "short", action: "github" })).to!.get("error")).toBe("invalid_request");
  expect((await gh.post({ ...authParams("nope"), action: "github" })).status).toBe(400);
  expect(gh.calls).toHaveLength(0);

  const { device } = await gh.start(params);
  expect((await gh.post({ ...params, device, action: "deny" })).to!.get("error")).toBe("access_denied");
  expect(gh.calls).toHaveLength(1);
});

test("GitHub mode: at most 60 calls to GitHub in 10 minutes", async () => {
  const gh = githubMode();
  const { client_id } = await client("none");
  const params = authParams(client_id);
  const { device } = await gh.start(params);
  for (let i = 1; i < 60; i++) expect((await gh.start(params)).status).toBe(200);
  clock += 6_000;
  for (const response of [await gh.start(params), await gh.check(params, device)]) {
    expect(response.status).toBe(429);
    expect(response.html).toContain("Too many attempts, try again in a few minutes");
  }
  expect(gh.calls).toHaveLength(60);
  expect((await gh.send(authorizeUrl(params))).status).toBe(200);
  clock += 600_000;
  expect((await gh.start(params)).status).toBe(200);
});

test("GitHub mode: GitHub down, answering with garbage, or misconfigured", async () => {
  const gh = githubMode();
  const { client_id } = await client("none");
  const params = authParams(client_id);
  const { device } = await gh.start(params);
  clock += 6_000;
  const good = { ...gh.replies };
  const garbage = [
    new Error("internal-detail"), new Response("<html>internal-detail</html>"), Response.json(null), Response.json({}),
    Response.json({ message: "internal-detail" }, { status: 500 }), Response.json({ error: "internal-detail" }),
  ];
  const badDevice = { device_code: DEVICE_CODE, user_code: "<b>internal-detail</b>", expires_in: 900 };
  const failures: [string, unknown][] = [
    ...[...garbage, badDevice].map((reply): [string, unknown] => [DEVICE_URL, reply]),
    ...garbage.map((reply): [string, unknown] => [TOKEN_URL, reply]),
    ...[...garbage, { id: String(OWNER) }, Response.json({ id: OWNER }, { status: 401 })].map((reply): [string, unknown] => [USER_URL, reply]),
  ];
  for (const [url, reply] of failures) {
    Object.assign(gh.replies, good, { [url]: reply });
    const response = url === DEVICE_URL ? await gh.start(params) : await gh.check(params, device);
    expect([url, response.status, response.to]).toEqual([url, 502, undefined]);
    expect(response.html).toContain("GitHub did not answer");
    expect(response.html).not.toContain("internal-detail");
  }

  const fresh = githubMode();
  for (const [error, hint] of [["device_flow_disabled", "Enable Device Flow"], ["incorrect_client_credentials", "ASTRAL_ROUTER_GITHUB_CLIENT_ID"]]) {
    fresh.replies[DEVICE_URL] = Response.json({ error }, { status: 400 });
    const atStart = await fresh.start(params);
    fresh.replies[DEVICE_URL] = good[DEVICE_URL];
    const started = await fresh.start(params);
    clock += 6_000;
    fresh.replies[TOKEN_URL] = { error };
    for (const response of [atStart, await fresh.check(params, started.device)]) {
      expect(response.status).toBe(502);
      expect(response.html).toContain(hint!);
    }
  }
});

test("without GitHub settings the key page is unchanged and GitHub is never called", async () => {
  let called = 0;
  const server = createOAuth({
    token: TOKEN, port: 8787, now: () => clock, fetch: async () => (called++, Response.json({})),
  });
  const { client_id } = await client("none");
  const params = authParams(client_id);
  const html = await (await server.handle(request(authorizeUrl(params))))!.text();
  expect(html).toContain('name="key"');
  expect(html).not.toContain("GitHub");
  for (const action of ["github", "check"]) {
    const response = (await server.handle(request("/authorize", { method: "POST", body: new URLSearchParams({ ...params, action }).toString() })))!;
    expect(new URL(response.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
  }
  expect(called).toBe(0);
});

test("client() tells signed-in clients apart, the same after a refresh", async () => {
  const who = (bearer: string) => oauth.client(request("/mcp", { method: "POST", headers: { authorization: `Bearer ${bearer}` } }));
  const signIn = async (name: string) => {
    const { client_id } = await client("none", name);
    return { client_id, tokens: await body(form("/token", codeGrant(client_id, await approve(client_id)))) };
  };
  const [a, b] = [await signIn("One"), await signIn("Two")];
  const refresh = { grant_type: "refresh_token", refresh_token: a.tokens.refresh_token, client_id: a.client_id };
  const again = await body(form("/token", refresh));
  expect(who(again.access_token)).toBe(who(a.tokens.access_token));
  expect(new Set([who(a.tokens.access_token), who(b.tokens.access_token), who(TOKEN)]).size).toBe(3);
  expect(who(TOKEN)).not.toContain(TOKEN);
});
