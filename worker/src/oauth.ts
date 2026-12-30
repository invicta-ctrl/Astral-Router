// Cloudflare-Workers-safe OAuth 2.1 + GitHub Device Flow (stateless HMAC + Web Crypto AES-256-GCM).
// Zero Node createCipheriv, zero redirect:"error", pure Uint8Array Web Crypto, full CORS for MCP web clients.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const MAX_BODY = 16 * 1024;
const CODE_SECONDS = 60;
const ACCESS_SECONDS = 3600;
const REFRESH_SECONDS = 90 * 86400;
const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"];
const GRANTS = ["authorization_code", "refresh_token"];
const RESOURCE_METADATA = "/.well-known/oauth-protected-resource";
const GOOGLE_CALLBACK = /^https:\/\/oauth-redirect(-sandbox|-test)?\.googleusercontent\.com\/[ra]\/(?!\.\.?$)[A-Za-z0-9._~-]+$/;
const CHATGPT_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/(?!\.\.?$)[A-Za-z0-9._~-]+$/;
const ALLOWED_REDIRECTS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://platform.openai.com/apps-manage/oauth",
]);
const GITHUB_DEVICE_URL = "https://github.com/login/device/code";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_DEVICE_PAGE = "https://github.com/login/device";
const GITHUB_CALLS = 60;
const GITHUB_WINDOW_MS = 10 * 60_000;
const DEVICE_SECONDS = 900;
const COUNTDOWN_SCRIPT =
  `(()=>{const f=document.querySelector("form"),b=document.getElementById("chk");if(!f)return;let s=false;` +
  `f.addEventListener("submit",e=>{if(s){e.preventDefault();return;}s=true;const t=e.submitter;` +
  `if(t&&t.name){const h=document.createElement("input");h.type="hidden";h.name=t.name;h.value=t.value;f.appendChild(h);}` +
  `f.querySelectorAll("button").forEach(x=>x.disabled=true);if(t===b)b.textContent="Checking GitHub\\u2026";});` +
  `if(!b)return;let n=parseInt(b.dataset.wait||"0",10);if(!(n>0))return;const l=b.textContent;b.disabled=true;` +
  `const tick=()=>{if(n<=0){b.disabled=false;b.textContent=l;return;}b.textContent="Wait "+n+"s\\u2026";n--;setTimeout(tick,1000);};tick();})();`;
const COUNTDOWN_HASH = createHash("sha256").update(COUNTDOWN_SCRIPT).digest("base64");

type Payload = {
  t: "client" | "code" | "access" | "refresh";
  exp?: number;
  uris?: string[]; auth?: string; name?: string;
  cid?: string; uri?: string; aud?: string; challenge?: string; jti?: string;
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
};

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS, ...headers },
  });

const fail = (error: string, status = 400, headers?: Record<string, string>) => json({ error }, status, headers);

export const timingSafeSame = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const s256 = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

function allowedRedirect(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (ALLOWED_REDIRECTS.has(value) || GOOGLE_CALLBACK.test(value) || CHATGPT_CALLBACK.test(value)) return true;
  try {
    const u = new URL(value);
    return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch {
    return false;
  }
}

function redirect(base: string, params: Record<string, string | null | undefined>) {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  return new Response(null, { status: 303, headers: { Location: url.toString(), "Cache-Control": "no-store" } });
}

function basicAuth(header: string | null) {
  const encoded = /^Basic +([^\s]+)$/i.exec(header ?? "")?.[1];
  if (!encoded) return;
  const decoded = Buffer.from(encoded, "base64").toString("utf8");
  const split = decoded.indexOf(":");
  if (split < 0) return;
  try {
    return {
      id: decodeURIComponent(decoded.slice(0, split).replaceAll("+", " ")),
      secret: decodeURIComponent(decoded.slice(split + 1).replaceAll("+", " ")),
    };
  } catch {
    return;
  }
}

async function readBody(request: Request, maxBytes: number): Promise<{ text: string; tooLarge: boolean }> {
  const buf = Buffer.from(await request.arrayBuffer());
  if (buf.length > maxBytes) return { text: "", tooLarge: true };
  return { text: buf.toString("utf8"), tooLarge: false };
}

export function createWorkerOAuth(opts: {
  token: string;
  publicHost: string;
  resourceName: string;
  keyPrefix: string;
  tokenLabel: string;
  github?: { clientId: string; userId: number };
  now?: () => number;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}) {
  const { token, publicHost, resourceName, keyPrefix, tokenLabel, github, now = Date.now, fetch: send = globalThis.fetch } = opts;
  const page = (body: string, status = 200, withScript = false) => new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
      `<title>${escapeHtml(resourceName)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:10vh auto;padding:0 1rem}` +
      `input{width:100%;font:inherit;padding:.5rem;margin:.5rem 0 1rem;box-sizing:border-box}` +
      `button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}button:disabled{opacity:.6;cursor:wait}.err{color:#b00}` +
      `.code{font:700 1.6rem/1.4 ui-monospace,monospace;letter-spacing:.15em;text-align:center;padding:.75rem;background:#f4f4f5;border-radius:6px}</style>${body}` +
      (withScript ? `<script>${COUNTDOWN_SCRIPT}</script>` : ""),
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
        // No form-action: Chrome applies it to the 303 redirect after POST /authorize, which breaks OAuth sign-in.
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline';${withScript ? ` script-src 'sha256-${COUNTDOWN_HASH}';` : ""} base-uri 'none'; frame-ancestors 'none'`,
      },
    },
  );
  const problem = (message: string, status: number) => page(`<h1>${escapeHtml(resourceName)}</h1><p class="err">${message}</p>`, status);
  const noAnswer = (detail = "") =>
    problem(`GitHub did not answer${detail ? ` (${escapeHtml(detail)})` : ""}. Please click Back or try again in a moment.`, 502);

  const key = createHmac("sha256", token).update(`${keyPrefix} oauth v1`).digest();
  const mac = (s: string) => createHmac("sha256", key).update(s).digest("base64url");
  const seconds = () => Math.floor(now() / 1000);
  const usedCodes = new Map<string, number>();
  const secretFor = (clientId: string) => mac(`client_secret:${clientId}`);

  function seal(payload: Payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${mac(body)}`;
  }

  function unseal(value: string | null, type: Payload["t"]) {
    const [body, signature, extra] = (value ?? "").split(".");
    if (!body || !signature || extra !== undefined || !timingSafeSame(signature, mac(body))) return;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as Payload;
    if (payload.t === type && (payload.exp === undefined || payload.exp > seconds())) return payload;
  }

  const deviceKeyBytes = new Uint8Array(createHmac("sha256", token).update(`${keyPrefix} github device v1`).digest());
  let aesKeyPromise: Promise<CryptoKey> | undefined;
  const getAesKey = () => (aesKeyPromise ??= crypto.subtle.importKey("raw", deviceKeyBytes, "AES-GCM", false, ["encrypt", "decrypt"]));
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  type Device = { d: string; u: string; exp: number; iv?: number; next?: number };
  const inFlightDevices = new Set<string>();

  async function lock(device: Device, context: string) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aesKey = await getAesKey();
    const ct = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(context), tagLength: 128 }, aesKey, enc.encode(JSON.stringify(device))),
    );
    const out = new Uint8Array(iv.length + ct.length);
    out.set(iv, 0);
    out.set(ct, iv.length);
    return Buffer.from(out).toString("base64url");
  }

  async function unlock(value: string, context: string): Promise<Device | undefined> {
    try {
      const raw = new Uint8Array(Buffer.from(value, "base64url"));
      if (raw.length <= 28) return undefined;
      const aesKey = await getAesKey();
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: raw.subarray(0, 12), additionalData: enc.encode(context), tagLength: 128 },
        aesKey,
        raw.subarray(12),
      );
      const device = JSON.parse(dec.decode(plain)) as Device;
      if (device.exp > seconds()) return device;
    } catch {
      // altered, truncated, or made for another request
    }
  }

  const calls: number[] = [];
  async function askGitHub(url: string, init: { method?: string; body?: URLSearchParams; headers?: Record<string, string> }) {
    while (calls.length && calls[0]! <= now() - GITHUB_WINDOW_MS) calls.shift();
    if (calls.length >= GITHUB_CALLS) return problem("Too many attempts, try again in a few minutes.", 429);
    calls.push(now());
    let lastDetail = "network_error";
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await send(url, {
          ...init,
          headers: { Accept: "application/json", "User-Agent": keyPrefix, ...init.headers },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status >= 300 && response.status < 400) {
          lastDetail = `redirect_${response.status}`;
          continue;
        }
        const rawText = await response.text();
        let answer: Record<string, unknown>;
        try {
          answer = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          lastDetail = `non_json_http_${response.status}`;
          if (attempt === 0 && (response.status >= 500 || response.status === 429)) {
            await new Promise((r) => setTimeout(r, 800));
            continue;
          }
          return noAnswer(lastDetail);
        }
        if (answer.error === "device_flow_disabled") return problem("Turn on &quot;Enable Device Flow&quot; in your GitHub OAuth app.", 502);
        if (answer.error === "incorrect_client_credentials") return problem("Check GitHub client ID secret.", 502);
        if (response.ok || typeof answer.error === "string") return answer;
        lastDetail = `http_${response.status}`;
        if (attempt === 0 && (response.status >= 500 || response.status === 429)) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        return noAnswer(lastDetail);
      } catch (err) {
        lastDetail = err instanceof Error ? err.name : "fetch_error";
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
      }
    }
    return noAnswer(lastDetail);
  }

  function originOf(request: Request) {
    const url = new URL(request.url);
    const host = (request.headers.get("host") ?? url.host).toLowerCase();
    if (host.startsWith("127.0.0.1:") || host.startsWith("localhost:")) return `http://${host}`;
    if (host === publicHost.toLowerCase() || host.endsWith(".workers.dev")) return `https://${host}`;
    return undefined;
  }

  function validResource(origin: string, value: string | null): string | undefined {
    if (!value) return `${origin}/mcp`;
    const norm = value.replace(/\/+$/, "");
    return norm === origin || norm === `${origin}/mcp` ? norm : undefined;
  }

  async function register(request: Request) {
    const body = await readBody(request, MAX_BODY);
    if (body.tooLarge) return fail("invalid_client_metadata", 413);
    let meta: Record<string, unknown> | null = null;
    try { meta = JSON.parse(body.text); } catch { /* handled below */ }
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
      const body = await readBody(request, MAX_BODY);
      if (body.tooLarge) return problem("The request is too large.", 413);
      params = new URLSearchParams(body.text);
    }
    const clientId = params.get("client_id");
    const redirectUri = params.get("redirect_uri") ?? "";
    const client = unseal(clientId, "client");
    if (!client?.uris!.includes(redirectUri)) {
      return problem("Unknown application or redirect address. Remove the connector and add it again.", 400);
    }
    const state = params.get("state");
    const aud = validResource(origin, params.get("resource"));
    const challenge = params.get("code_challenge") ?? "";
    const error = !params.get("response_type") ? "invalid_request"
      : params.get("response_type") !== "code" ? "unsupported_response_type"
      : params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge) ? "invalid_request"
      : !aud ? "invalid_target"
      : undefined;
    if (error) return redirect(redirectUri, { error, state });

    const approve = () => redirect(redirectUri, {
      code: seal({
        t: "code", cid: clientId!, uri: redirectUri, aud: aud!, challenge,
        jti: randomBytes(16).toString("base64url"), exp: seconds() + CODE_SECONDS,
      }),
      state,
    });
    const deny = () => redirect(redirectUri, { error: "access_denied", state });

    const hidden = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource"]
      .map((name) => [name, params.get(name)] as const)
      .filter(([, v]) => v !== null)
      .map(([n, v]) => `<input type="hidden" name="${n}" value="${escapeHtml(v!)}">`)
      .join("");
    const who = escapeHtml(client.name || new URL(redirectUri).hostname);
    const view = (inner: string, alert = "", status = 200, withScript = false) => page(
      `<h1>Connect to ${escapeHtml(resourceName)}</h1><p><strong>${who}</strong> wants to connect to ${escapeHtml(resourceName)}.</p>` +
        (alert ? `<p class="err">${alert}</p>` : "") +
        `<form method="post" action="/authorize">${hidden}${inner}</form>`,
      status,
      withScript,
    );

    if (!github) {
      if (posted) {
        if (params.get("action") !== "approve") return deny();
        if (timingSafeSame(params.get("key") ?? "", token)) return approve();
      }
      return view(
        `<label for="key">${escapeHtml(tokenLabel)}</label>` +
          `<input type="password" id="key" name="key" autocomplete="off" required>` +
          `<button name="action" value="approve">Approve</button>` +
          `<button name="action" value="deny" formnovalidate>Deny</button>`,
        posted ? "That key is not correct." : "",
        posted ? 401 : 200,
      );
    }

    const start = (alert = "") => view(
      `<button name="action" value="github">Continue with GitHub</button><button name="action" value="deny">Deny</button>`,
      alert,
      alert ? 400 : 200,
    );
    const startAgain = () => start("That sign-in expired or could not be read. Please start again.");
    const codePage = (userCode: string, device: string, status = "", waitSec = 0) => view(
      `<p>Open <a href="${GITHUB_DEVICE_PAGE}" target="_blank" rel="noreferrer noopener">${GITHUB_DEVICE_PAGE}</a> and enter this code:</p>` +
        `<p class="code">${escapeHtml(userCode)}</p>` +
        `<input type="hidden" name="device" value="${escapeHtml(device)}">` +
        `<button id="chk" name="action" value="check" data-wait="${Math.max(0, Math.ceil(waitSec))}">I have entered the code</button>` +
        `<button name="action" value="github">Get a new code</button>` +
        `<button name="action" value="deny">Deny</button>`,
      status,
      200,
      true,
    );
    const context = JSON.stringify([origin, clientId, redirectUri, challenge, state ?? ""]);

    if (!posted) return start();
    const action = params.get("action");
    if (action === "deny") return deny();
    if (action === "github") {
      const answer = await askGitHub(GITHUB_DEVICE_URL, { method: "POST", body: new URLSearchParams({ client_id: github.clientId }) });
      if (answer instanceof Response) return answer;
      const d = answer.device_code, u = answer.user_code, ttl = Number(answer.expires_in);
      if (typeof d !== "string" || !d || typeof u !== "string" || !u) return start("GitHub did not return a device code. Click Continue with GitHub to retry.");
      const exp = seconds() + Math.min(DEVICE_SECONDS, ttl > 0 ? ttl : DEVICE_SECONDS);
      const iv = Math.max(5, Number(answer.interval) || 5);
      const next = seconds() + iv + 1;
      return codePage(u, await lock({ d, u, exp, iv, next }, context), "", iv + 1);
    }
    if (action !== "check") return start();

    const sealed = params.get("device") ?? "";
    const device = await unlock(sealed, context);
    if (!device) return startAgain();
    const iv = Math.max(5, device.iv ?? 5);
    const remaining = Math.max(0, (device.next ?? 0) - seconds());
    if (remaining > 0) {
      return codePage(
        device.u,
        sealed,
        `Waiting ${remaining}s before checking GitHub (not sent to GitHub, so the cooldown did not increase).`,
        remaining,
      );
    }
    const flightKey = s256(device.d);
    if (inFlightDevices.has(flightKey)) {
      return codePage(device.u, sealed, `Already checking GitHub for code ${device.u}. Wait ${iv + 1}s, then click once if needed.`, iv + 1);
    }
    inFlightDevices.add(flightKey);
    let answer: Record<string, unknown> | Response;
    try {
      answer = await askGitHub(GITHUB_TOKEN_URL, {
        method: "POST",
        body: new URLSearchParams({ client_id: github.clientId, device_code: device.d, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }),
      });
    } finally {
      inFlightDevices.delete(flightKey);
    }
    if (answer instanceof Response) {
      const msg = (await answer.text()).match(/<p class="err">([^<]+)<\/p>/)?.[1] ?? `HTTP ${answer.status}`;
      const nextSealed = await lock({ ...device, iv, next: seconds() + iv + 1 }, context);
      return codePage(device.u, nextSealed, `Token check failed: ${msg} — wait ${iv + 1}s and click once to retry.`, iv + 1);
    }
    if (answer.error === "slow_down") {
      const newIv = Math.max(iv + 5, Number(answer.interval) || iv + 5);
      const wait = newIv + 1;
      const nextSealed = await lock({ ...device, iv: newIv, next: seconds() + wait }, context);
      return codePage(device.u, nextSealed, `GitHub asked to slow down. Wait ${wait}s (clicking early will not increase this timer), or click "Get a new code".`, wait);
    }
    if (answer.error === "authorization_pending") {
      const wait = iv + 1;
      const nextSealed = await lock({ ...device, iv, next: seconds() + wait }, context);
      return codePage(device.u, nextSealed, `GitHub still reports code ${device.u} as pending. Finish approving at github.com/login/device, then click when the timer finishes.`, wait);
    }
    if (answer.error === "access_denied") return deny();
    if (answer.error === "expired_token" || answer.error === "incorrect_device_code") return startAgain();
    if (typeof answer.access_token !== "string" || !answer.access_token) {
      const wait = iv + 1;
      const nextSealed = await lock({ ...device, iv, next: seconds() + wait }, context);
      return codePage(device.u, nextSealed, `GitHub returned "${escapeHtml(String(answer.error ?? "no_access_token"))}". Wait ${wait}s or click "Get a new code".`, wait);
    }

    const user = await askGitHub(GITHUB_USER_URL, { headers: { Authorization: `Bearer ${answer.access_token}` } });
    if (user instanceof Response) {
      const msg = (await user.text()).match(/<p class="err">([^<]+)<\/p>/)?.[1] ?? `HTTP ${user.status}`;
      return codePage(device.u, sealed, `GitHub user check failed: ${msg} — click "Get a new code" to retry.`, iv + 1);
    }
    if (typeof user.id !== "number") return noAnswer("missing_user_id");
    if (user.id !== github.userId) return problem("That GitHub account is not the owner of this server.", 403);
    return approve();
  }

  async function exchange(request: Request, origin: string) {
    const body = await readBody(request, MAX_BODY);
    if (body.tooLarge) return fail("invalid_request", 413);
    const params = new URLSearchParams(body.text);
    const header = request.headers.get("authorization");
    const basic = basicAuth(header);
    const clientId = basic?.id ?? params.get("client_id");
    const client = unseal(clientId, "client");
    if (basic && params.get("client_id") && params.get("client_id") !== basic.id) return fail("invalid_client", 401);
    const secret = client?.auth === "client_secret_basic" ? basic?.secret
      : client?.auth === "client_secret_post" && !basic ? params.get("client_secret")
      : undefined;
    if (!client || (client.auth !== "none" && !timingSafeSame(secret ?? "", secretFor(clientId!)))) {
      return fail("invalid_client", 401, /^Basic/i.test(header ?? "") ? { "WWW-Authenticate": `Basic realm="${keyPrefix}"` } : {});
    }

    const grant = params.get("grant_type");
    if (!grant) return fail("invalid_request");
    if (!GRANTS.includes(grant)) return fail("unsupported_grant_type");
    const isCode = grant === "authorization_code";
    const resource = `${origin}/mcp`;
    let aud = resource;

    if (isCode) {
      const code = unseal(params.get("code"), "code");
      const verifier = params.get("code_verifier") ?? "";
      const nowSeconds = seconds();
      for (const [k, exp] of usedCodes) if (exp <= nowSeconds) usedCodes.delete(k);
      if (!code || code.cid !== clientId || code.uri !== params.get("redirect_uri") || !timingSafeSame(s256(verifier), code.challenge!) || usedCodes.has(code.jti!)) {
        return fail("invalid_grant");
      }
      const reqRes = params.get("resource");
      if (reqRes && validResource(origin, reqRes) !== code.aud) return fail("invalid_target");
      usedCodes.set(code.jti!, code.exp!);
      aud = code.aud!;
    } else {
      const refresh = unseal(params.get("refresh_token"), "refresh");
      if (!refresh || refresh.cid !== clientId) return fail("invalid_grant");
      const reqRes = params.get("resource");
      if (reqRes && validResource(origin, reqRes) !== refresh.aud) return fail("invalid_target");
      aud = refresh.aud!;
    }

    return json({
      access_token: seal({ t: "access", cid: clientId!, aud, exp: seconds() + ACCESS_SECONDS }),
      token_type: "Bearer",
      expires_in: ACCESS_SECONDS,
      refresh_token: seal({ t: "refresh", cid: clientId!, aud, exp: seconds() + REFRESH_SECONDS }),
    });
  }

  function handle(request: Request) {
    const path = new URL(request.url).pathname;
    const discovery = [RESOURCE_METADATA, `${RESOURCE_METADATA}/mcp`, "/.well-known/oauth-authorization-server"].includes(path);
    const allow = path === "/authorize" ? "GET, POST" : path === "/register" || path === "/token" ? "POST" : "";
    if (!discovery && !allow) return;
    const origin = originOf(request);
    if (!origin) return new Response("Not found", { status: 404 });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (discovery) {
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, OPTIONS", ...CORS } });
      if (path === "/.well-known/oauth-authorization-server") {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          grant_types_supported: GRANTS,
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: AUTH_METHODS,
        });
      }
      return json({
        resource: path.endsWith("/mcp") ? `${origin}/mcp` : origin,
        authorization_servers: [origin],
        resource_name: resourceName,
      });
    }
    if (!allow.split(", ").includes(request.method)) {
      return new Response("Method not allowed", { status: 405, headers: { Allow: allow, ...CORS } });
    }
    if (path === "/register") return register(request);
    return path === "/authorize" ? authorize(request, origin) : exchange(request, origin);
  }

  function guard(request: Request) {
    const sent = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    if (sent && timingSafeSame(sent, token)) return;
    const origin = originOf(request);
    const tokAud = sent ? unseal(sent, "access")?.aud : undefined;
    if (origin && (tokAud === `${origin}/mcp` || tokAud === origin)) return;
    const reqPath = new URL(request.url).pathname;
    const metaSuffix = reqPath === "/mcp" ? "/mcp" : "";
    const challenge = [
      origin && `resource_metadata="${origin}${RESOURCE_METADATA}${metaSuffix}"`,
      sent && 'error="invalid_token"',
    ].filter(Boolean).join(", ");
    return new Response("Unauthorized", { status: 401, headers: { "WWW-Authenticate": `Bearer ${challenge}`.trim(), ...CORS } });
  }

  function clientOf(request: Request) {
    const sent = /^Bearer +(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
    const cid = sent ? unseal(sent, "access")?.cid : undefined;
    const name = cid ? unseal(cid, "client")?.name : undefined;
    return name || (cid ? `client:${cid.slice(0, 8)}` : "owner");
  }

  return { handle, guard, clientOf };
}
