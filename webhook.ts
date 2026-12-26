// GitHub push webhook: a signed push to main asks start-remote.ps1 to run update.ps1. It can do nothing else.
import { createHmac, timingSafeEqual } from "node:crypto";

export async function webhook(request: Request, secret: string, requestUpdate: () => void) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  const body = Buffer.from(await request.arrayBuffer());
  const sent = Buffer.from(request.headers.get("x-hub-signature-256") ?? "");
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) return new Response("Unauthorized", { status: 401 });
  if (request.headers.get("x-github-event") !== "push" || JSON.parse(body.toString()).ref !== "refs/heads/main") {
    return new Response("Ignored");
  }
  requestUpdate();
  return new Response("Update requested", { status: 202 });
}
