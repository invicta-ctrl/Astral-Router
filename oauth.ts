// OAuth 2.1 for --http mode, single owner. Nothing is stored: everything issued is base64url(JSON) + "." + HMAC
// under a key derived from ASTRAL_ROUTER_TOKEN, so changing that token revokes all of it. Never log any of these values.
// The owner approves by pasting that token or, with GitHub settings, by GitHub's device flow.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { getOAuthProtectedResourceMetadataUrl, oauthMetadataResponse, readRequestBody } from "@modelcontextprotocol/server";

const MAX_BODY = 16 * 1024;
const CODE_SECONDS = 60;
const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 90 * 86400;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
const GRANTS = ["authorization_code", "refresh_token"];
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
// One plain path segment: no userinfo, port, query, fragment, dot segment or percent-encoding.
const GOOGLE_CALLBACK = /^https:\/\/oauth-redirect(-sandbox|-test)?\.googleusercontent\.com\/[ra]\/(?!\.\.?$)[A-Za-z0-9._~-]+$/;
const GITHUB_DEVICE_PAGE = "https://github.com/login/device";
const GITHUB_DEVICE_CODE = "https://github.com/login/device/code";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";
const GITHUB_CALLS = 60;
const GITHUB_WINDOW_MS = 600_000;

type Payload = {
  t: "client" | "code" | "access" | "refresh";
  exp?: number; aud?: string; cid?: string; cc?: string; uri?: string; jti?: string;
  uris?: string[]; auth?: string; name?: string;
};

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const allowedRedirect = (uri: unknown) =>
  typeof uri === "string" && (uri === "https://claude.ai/api/mcp/auth_callback" || GOOGLE_CALLBACK.test(uri));

const json = (body: object, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
const fail = (error: string, status = 400, headers?: Record<string, string>) => json({ error }, status, headers);

const STYLE = "body{font:16px/1.5 system-ui,sans-serif;margin:2rem auto;max-width:28rem;padding:0 1rem}" +
  "input,button{font:inherit;padding:.5rem;margin:.25rem .5rem .25rem 0}input[type=password]{box-sizing:border-box;width:100%}" +
  "[role=alert]{color:#a00}.code{font:700 2rem monospace;letter-spacing:.1em}";
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  // No form-action: Chrome applies it to the redirect after the form is posted, which would break sign-in.
  "Content-Security-Policy": `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'sha256-${sha256(STYLE).toString("base64")}'`,
};

function page(body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<title>Astral Router sign-in</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`,
    { status, headers: PAGE_HEADERS },
  );
}

/** Redirect to an already validated redirect_uri. */
function back(uri: string, params: Record<string, string | null>) {
  const url = new URL(uri);
  for (const [name, value] of Object.entries(params)) if (value !== null) url.searchParams.set(name, value);
  return new Response(null, {
    status: 303,
    headers: { Location: url.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

const problem = (text: string, status: number) => page(`<h1>Cannot sign in</h1><p>${text}</p>`, status);
const noAnswer = () => problem("GitHub did not answer. Try again in a moment.", 502);

function basicAuth(header: string) {
  const pair = Buffer.from(/^Basic +(\S+)$/i.exec(header)?.[1] ?? "", "base64").toString();
  const colon = pair.indexOf(":");
  if (colon < 0) return;
  const decode = (s: string) => decodeURIComponent(s.replace(/\+/g, " "));
  try {
    return { id: decode(pair.slice(0, colon)), secret: decode(pair.slice(colon + 1)) };
  } catch {
    return;
  }
}

export function createOAuth({ token, port, publicHost, now = Date.now, github, fetch: send = globalThis.fetch }: {
  token: string; port: number; publicHost?: string; now?: () => number;
  github?: { clientId: string; userId: number };
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const key = createHmac("sha256", token).update("astral-router oauth v1").digest();
  const mac = (s: string) => createHmac("sha256", key).update(s).digest("base64url");
  const seconds = () => Math.floor(now() / 1000);
  const usedCodes = new Map<string, number>();
  // base64url never contains ":", so a client secret can never double as the signature of a payload.
  const secretFor = (clientId: string) => mac(`client_secret:${clientId}`);

  function seal(payload: Payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${mac(body)}`;
  }

  function unseal(value: string | null, type: Payload["t"]) {
    const [body, signature, extra] = (value ?? "").split(".");
    if (!body || !signature || extra !== undefined || !same(signature, mac(body))) return;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as Payload;
    if (payload.t === type && (payload.exp === undefined || payload.exp > seconds())) return payload;
  }

  // The GitHub device_code is a credential: it goes through the browser only encrypted, bound to this one request.
  const deviceKey = createHmac("sha256", token).update("astral-router github device v1").digest();
  type Device = { d: string; u: string; exp: number; iv?: number; next?: number };
  const inFlightDevices = new Set<string>();

  function lock(device: Device, context: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", deviceKey, iv);
    cipher.setAAD(Buffer.from(context));
    const data = Buffer.concat([cipher.update(JSON.stringify(device)), cipher.final()]);
    return Buffer.concat([iv, data, cipher.getAuthTag()]).toString("base64url");
  }

  function unlock(value: string, context: string) {
    try {
      const raw = Buffer.from(value, "base64url");
      const decipher = createDecipheriv("aes-256-gcm", deviceKey, raw.subarray(0, 12), { authTagLength: 16 });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(raw.subarray(-16));
      const device = JSON.parse(Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString()) as Device;
      if (device.exp > seconds()) return device;
    } catch {
      // altered, truncated, or made for another request
    }
  }

  const calls: number[] = [];
  /** GitHub's JSON answer, or the page to show instead. */
  async function askGitHub(url: string, init: { method?: string; body?: URLSearchParams; headers?: Record<string, string> }) {
    while (calls.length && calls[0]! <= now() - GITHUB_WINDOW_MS) calls.shift();
    if (calls.length >= GITHUB_CALLS) return problem("Too many attempts, try again in a few minutes.", 429);
    calls.push(now());
    try {
      const response = await send(url, {
        ...init,
        headers: { Accept: "application/json", "User-Agent": "astral-router", ...init.headers },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      const answer = await response.json() as Record<string, unknown>;
      if (answer.error === "device_flow_disabled") return problem("Turn on &quot;Enable Device Flow&quot; in your GitHub OAuth app.", 502);
      if (answer.error === "incorrect_client_credentials") return problem("Check ASTRAL_ROUTER_GITHUB_CLIENT_ID in .env.", 502);
      // OAuth errors can come with any status; anything else must be a success.
      return response.ok || typeof answer.error === "string" ? answer : noAnswer();
    } catch {
      return noAnswer();
    }
  }

  /** The public origin named by Host, or undefined for a host we do not serve. X-Forwarded-* is ignored. */
  function originOf(request: Request) {
    const host = (request.headers.get("host") ?? "").toLowerCase();
    if (host === `127.0.0.1:${port}` || host === `localhost:${port}`) return `http://${host}`;
    if (/^[a-z0-9-]+\.trycloudflare\.com$/.test(host) || (publicHost && host === publicHost.toLowerCase())) {
      return `https://${host}`;
    }
  }

  async function register(request: Request) {
    const body = await readRequestBody(request, MAX_BODY);
    if (body.tooLarge) return fail("invalid_client_metadata", 413);
    let meta: Record<string, unknown> | null = null;
    try {
      meta = JSON.parse(body.text);
    } catch {
      // answered below
    }
    if (typeof meta !== "object" || !meta) return fail("invalid_client_metadata");
    const uris = (Array.isArray(meta.redirect_uris) ? meta.redirect_uris : []).filter(allowedRedirect) as string[];
    if (!uris.length) return fail("invalid_redirect_uri");
    const auth = (meta.token_endpoint_auth_method ?? "client_secret_basic") as string;
    if (!AUTH_METHODS.includes(auth)) return fail("invalid_client_metadata");
    const name = typeof meta.client_name === "string" ? meta.client_name.slice(0, 80) : undefined;
    const id = seal({ t: "client", uris, auth, name });
    return json({
      client_id: id,
      client_id_issued_at: seconds(),
      ...(auth !== "none" && { client_secret: secretFor(id), client_secret_expires_at: 0 }),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: auth,
      grant_types: GRANTS,
      response_types: ["code"],
    }, 201);
  }

  async function authorize(request: Request, origin: string) {
    const posted = request.method === "POST";
    let params = new URL(request.url).searchParams;
    if (posted) {
      const body = await readRequestBody(request, MAX_BODY);
      if (body.tooLarge) return problem("The request is too large.", 413);
      params = new URLSearchParams(body.text);
    }
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri") ?? "";
    const client = unseal(clientId, "client");
    // Never redirect until both the client and the redirect address are known to be good.
    if (!client?.uris!.includes(redirectUri)) {
      return problem("Unknown application or redirect address. Remove the connector and add it again.", 400);
    }
    const state = params.get("state");
    const resource = `${origin}/mcp`;
    const challenge = params.get("code_challenge") ?? "";
    const error = !params.get("response_type") ? "invalid_request"
      : params.get("response_type") !== "code" ? "unsupported_response_type"
      : params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge) ? "invalid_request"
      : (params.get("resource") ?? resource) !== resource ? "invalid_target"
      : "";
    if (error) return back(redirectUri, { error, state });

    const deny = () => back(redirectUri, { error: "access_denied", state });
    const approve = () => back(redirectUri, {
      code: seal({
        t: "code", cid: mac(clientId!), uri: redirectUri, cc: challenge, aud: resource,
        exp: seconds() + CODE_SECONDS, jti: randomBytes(16).toString("base64url"),
      }),
      state,
    });

    const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource"]
      .filter((name) => params.has(name))
      .map((name) => `<input type="hidden" name="${name}" value="${escapeHtml(params.get(name)!)}">`)
      .join("");
    const form = (fields: string) => `<form method="post" action="/authorize">${hidden}${fields}</form>`;
    const view = (content: string, status = 200) => page(
      `<h1>Connect to Astral Router</h1>` +
        `<p><strong>${escapeHtml(client.name || "An unnamed application")}</strong> asks for access. ` +
        `It will return to <strong>${escapeHtml(new URL(redirectUri).host)}</strong>.</p>` +
        content,
      status,
    );
    const consent = (alert: string, status: number, fields: string) => view(
      `<p>Approve only if you started this connection yourself just now.</p>` +
        (alert && `<p role="alert">${alert}</p>`) + form(fields),
      status,
    );

    if (!github) {
      if (posted) {
        if (params.get("action") !== "approve") return deny();
        if (same(params.get("key") ?? "", token)) return approve();
      }
      return consent(posted ? "That key is not correct." : "", posted ? 401 : 200,
        `<label for="key">ASTRAL_ROUTER_TOKEN from the .env file on your computer</label>` +
          `<input type="password" id="key" name="key" autocomplete="off" required>` +
          `<button name="action" value="approve">Approve</button>` +
          `<button name="action" value="deny" formnovalidate>Deny</button>`,
      );
    }

    // GitHub mode: no key is ever read here.
    const start = (alert = "") => consent(alert, alert ? 400 : 200,
      `<button name="action" value="github">Continue with GitHub</button><button name="action" value="deny">Deny</button>`);
    const startAgain = () => start("That sign-in expired or could not be read. Please start again.");
    const codePage = (userCode: string, device: string, status = "") => view(
      `<p>Open <a href="${GITHUB_DEVICE_PAGE}" target="_blank" rel="noreferrer noopener">${GITHUB_DEVICE_PAGE}</a> and enter this code:</p>` +
        `<p class="code">${escapeHtml(userCode)}</p>` +
        `<p>Enter this code only if you opened this page yourself. Never enter a code that someone sent you.</p>` +
        (status && `<p role="status">${status}</p>`) +
        form(`<input type="hidden" name="device" value="${escapeHtml(device)}">` +
          `<button name="action" value="check">I have entered the code</button>` +
          `<button name="action" value="github">Get a new code</button>` +
          `<button name="action" value="deny">Deny</button>`),
    );
    if (!posted) return start();
    const action = params.get("action");
    const context = JSON.stringify([clientId, redirectUri, challenge, state, resource]);

    if (action === "github") {
      const answer = await askGitHub(GITHUB_DEVICE_CODE, { method: "POST", body: new URLSearchParams({ client_id: github.clientId }) });
      if (answer instanceof Response) return answer;
      const { device_code, user_code, expires_in } = answer;
      if (typeof device_code !== "string" || !device_code || typeof user_code !== "string" ||
        !/^[A-Z0-9-]{4,20}$/.test(user_code) || typeof expires_in !== "number" || !(expires_in > 0)) return noAnswer();
      const iv = Math.max(5, Number(answer.interval) || 5);
      return codePage(user_code, lock({ d: device_code, u: user_code, exp: seconds() + Math.min(expires_in, 600), iv, next: seconds() + iv + 1 }, context));
    }
    if (action !== "check") return deny();

    const sealed = params.get("device") ?? "";
    const device = unlock(sealed, context);
    if (!device) return startAgain();
    const iv = Math.max(5, device.iv ?? 5);
    const remaining = Math.max(0, (device.next ?? 0) - seconds());
    if (remaining > 0) {
      return codePage(device.u, sealed, `Waiting ${remaining}s before checking GitHub (not sent to GitHub, so the cooldown did not increase).`);
    }
    const flightKey = sha256(device.d).toString("base64url");
    if (inFlightDevices.has(flightKey)) {
      return codePage(device.u, sealed, `Already checking GitHub. Wait ${iv + 1}s, then try again.`);
    }
    inFlightDevices.add(flightKey);
    let answer: Record<string, unknown> | Response;
    try {
      answer = await askGitHub(GITHUB_TOKEN, {
        method: "POST",
        body: new URLSearchParams({ client_id: github.clientId, device_code: device.d, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
      });
    } finally {
      inFlightDevices.delete(flightKey);
    }
    if (answer instanceof Response) return answer;
    if (answer.error === "authorization_pending") {
      const wait = iv + 1;
      return codePage(device.u, lock({ ...device, iv, next: seconds() + wait }, context), "GitHub has not confirmed yet. Finish there, wait a few seconds, then try again.");
    }
    if (answer.error === "slow_down") {
      const newIv = Math.max(iv + 5, Number(answer.interval) || iv + 5);
      const wait = newIv + 1;
      return codePage(device.u, lock({ ...device, iv: newIv, next: seconds() + wait }, context), `GitHub asked to slow down. Wait ${wait}s before trying again, or click "Get a new code".`);
    }
    if (answer.error === "access_denied") return deny();
    if (answer.error === "expired_token" || answer.error === "incorrect_device_code") return startAgain();
    if (answer.error || typeof answer.access_token !== "string" || !answer.access_token) return noAnswer();
    // The GitHub token is used for this one call and then dropped.
    const user = await askGitHub(GITHUB_USER, { headers: { Authorization: `Bearer ${answer.access_token}` } });
    if (user instanceof Response) return user;
    if (typeof user.id !== "number") return noAnswer();
    return user.id === github.userId ? approve() : problem("This GitHub account is not allowed.", 403);
  }

  async function exchange(request: Request, origin: string) {
    const body = await readRequestBody(request, MAX_BODY);
    if (body.tooLarge) return fail("invalid_request", 413);
    const params = new URLSearchParams(body.text);
    const header = request.headers.get("authorization") ?? "";
    const basic = basicAuth(header);
    if (basic && (params.get("client_id") ?? basic.id) !== basic.id) return fail("invalid_request");
    const clientId = basic?.id ?? params.get("client_id") ?? "";
    const client = unseal(clientId, "client");
    const secret = client?.auth === "client_secret_basic" ? basic?.secret
      : client?.auth === "client_secret_post" && !basic ? params.get("client_secret")
      : undefined;
    if (!client || (client.auth !== "none" && !same(secret ?? "", secretFor(clientId)))) {
      return fail("invalid_client", 401, /^Basic/i.test(header) ? { "WWW-Authenticate": 'Basic realm="astral-router"' } : {});
    }

    const grant = params.get("grant_type");
    if (!grant) return fail("invalid_request");
    if (!GRANTS.includes(grant)) return fail("unsupported_grant_type");
    const isCode = grant === "authorization_code";
    const sent = params.get(isCode ? "code" : "refresh_token");
    if (!sent) return fail("invalid_request");
    const granted = unseal(sent, isCode ? "code" : "refresh");
    const resource = `${origin}/mcp`;
    const cid = mac(clientId);
    if (!granted || granted.cid !== cid || granted.aud !== resource || (params.get("resource") ?? resource) !== resource) {
      return fail("invalid_grant");
    }
    // Google requires the same refresh token back on refresh.
    let refresh = sent;
    if (isCode) {
      const verifier = params.get("code_verifier") ?? "";
      if (params.get("redirect_uri") !== granted.uri || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        sha256(verifier).toString("base64url") !== granted.cc) return fail("invalid_grant");
      for (const [jti, exp] of usedCodes) if (exp <= seconds()) usedCodes.delete(jti);
      if (usedCodes.has(granted.jti!)) return fail("invalid_grant");
      usedCodes.set(granted.jti!, granted.exp!);
      refresh = seal({ t: "refresh", cid, aud: resource, exp: seconds() + REFRESH_SECONDS });
    }
    return json({
      access_token: seal({ t: "access", cid, aud: resource, exp: seconds() + ACCESS_SECONDS }),
      token_type: "Bearer",
      expires_in: ACCESS_SECONDS,
      refresh_token: refresh,
    });
  }

  /** Answers the discovery and OAuth routes; undefined for any other path. */
  function handle(request: Request): Response | Promise<Response> | undefined {
    const url = new URL(request.url);
    const path = url.pathname;
    const discovery = [RESOURCE_METADATA, `${RESOURCE_METADATA}/mcp`, "/.well-known/oauth-authorization-server"].includes(path);
    const allow = path === "/authorize" ? "GET, POST" : path === "/register" || path === "/token" ? "POST" : "";
    if (!discovery && !allow) return;
    const origin = originOf(request);
    if (!origin) return new Response("Not found", { status: 404 });
    if (discovery) {
      if (path === RESOURCE_METADATA) url.pathname = `${RESOURCE_METADATA}/mcp`;
      return oauthMetadataResponse(new Request(url, request), {
        resourceServerUrl: new URL(`${origin}/mcp`),
        resourceName: "Astral Router",
        oauthMetadata: {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: GRANTS,
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: AUTH_METHODS,
        },
      });
    }
    if (!allow.split(", ").includes(request.method)) {
      return new Response("Method not allowed", { status: 405, headers: { Allow: allow } });
    }
    if (path === "/register") return register(request);
    return path === "/authorize" ? authorize(request, origin) : exchange(request, origin);
  }

  /** The 401 for /mcp, or undefined when the static token or an access token for this host was sent. */
  function guard(request: Request) {
    const sent = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (sent && same(sent, token)) return;
    const origin = originOf(request);
    if (sent && origin && unseal(sent, "access")?.aud === `${origin}/mcp`) return;
    const challenge = [
      origin && `resource_metadata="${getOAuthProtectedResourceMetadataUrl(new URL(`${origin}/mcp`))}"`,
      sent && 'error="invalid_token"',
    ].filter(Boolean).join(", ");
    return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": `Bearer ${challenge}`.trim() } });
  }

  /** Which signed-in client a request that passed guard() is from: a key to tell clients apart, not a secret. */
  function client(request: Request) {
    const sent = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
    return same(sent, token) ? "token" : unseal(sent, "access")?.cid ?? mac(sent); // tokens from before cid was in them
  }

  return { handle, guard, client };
}
