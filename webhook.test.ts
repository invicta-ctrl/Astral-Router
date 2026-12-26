import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { webhook } from "./webhook";

const SECRET = "s".repeat(64);
const MAIN = JSON.stringify({ ref: "refs/heads/main" });
async function send(body: string, { event = "push", secret = SECRET, signature }: { event?: string; secret?: string; signature?: string } = {}) {
  let updates = 0;
  const headers = { "X-GitHub-Event": event, "X-Hub-Signature-256": signature ?? `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` };
  const response = await webhook(new Request("https://x.test/github-webhook", { method: "POST", headers, body }), SECRET, () => updates++);
  return [response.status, updates];
}

test("only a signed push to main requests an update", async () => {
  expect(await send(MAIN)).toEqual([202, 1]);
  expect(await send(JSON.stringify({ ref: "refs/heads/other" }))).toEqual([200, 0]);
  expect(await send(MAIN, { event: "ping" })).toEqual([200, 0]);
  expect(await send(MAIN, { secret: "wrong" })).toEqual([401, 0]);
  expect(await send("not json", { secret: "wrong" })).toEqual([401, 0]);
  for (const signature of ["", "sha256=", "sha1=abc", `sha256=${"0".repeat(64)}`]) expect(await send(MAIN, { signature })).toEqual([401, 0]);
});
