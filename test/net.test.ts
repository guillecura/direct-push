// DIRECT_PUSH_NET=1 node --test test/net.test.ts
//
// The real APNs, no credentials needed: what each way of reaching it gets back. Skipped unless asked for, so the
// tests stay offline. The sandbox host with no provider token answers 403 MissingProviderToken, and a provider token
// signed with a throwaway key 403 InvalidProviderToken: APNs' own JSON, which only comes back over HTTP/2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as root from "../src/index.ts";
import { apns, apnsFetch, http2Fetch } from "../src/node.ts";
import { p8 } from "./fixtures.ts";

const skip = process.env.DIRECT_PUSH_NET !== "1" && "set DIRECT_PUSH_NET=1 to reach APNs";
const URL_ = "https://api.sandbox.push.apple.com/3/device/00";
const device = { platform: "apns" as const, token: "00".repeat(32), env: "sandbox" as const };
const throwaway = async () => ({ keyId: "ABCDE12345", teamId: "FGHIJ67890", privateKey: (await p8()).pem, topic: "com.example.app" });

test("Node's global fetch can't talk to APNs: it speaks HTTP/1.1 and can't read the answer", { skip }, async () => {
  const error = await fetch(URL_, { method: "POST", body: "{}", signal: AbortSignal.timeout(15_000) }).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof TypeError, "no Response at all");
  assert.equal(error.message, "fetch failed");
  const cause = error.cause as Error;
  assert.match(`${cause.name} ${cause.message}`, /HTTPParserError|HTTP\/1\.1 protocol/);
});

test("http2Fetch gets APNs' JSON reason, and asks again on the same connection", { skip }, async (t) => {
  const fetch = http2Fetch();
  t.after(() => fetch.close());
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(URL_, { method: "POST", body: "{}", signal: AbortSignal.timeout(15_000) });
    assert.equal(res.status, 403);
    assert.match(res.headers.get("apns-id") ?? "", /^[0-9A-F-]{36}$/i);
    assert.deepEqual(await res.json(), { reason: "MissingProviderToken" });
  }
  assert.equal(fetch.sessions, 1);
});

test("apns() from direct-push/node reaches APNs with no fetch given; the root's, on Node, says to use it", { skip }, async () => {
  const o = await throwaway();
  const r = await apns(o).send(device, { title: "Hi" });
  assert.deepEqual([r.status, r.reason, r.config, r.dead, r.retryable], [403, "InvalidProviderToken", true, false, false]);
  assert.equal(apnsFetch.sessions, 1);
  await apnsFetch.close();

  const wrong = await root.apns(o).send(device, { title: "Hi" });
  assert.deepEqual([wrong.status, wrong.config, wrong.retryable], [0, true, false]);
  assert.match(wrong.reason!, /direct-push\/node/);
});

test("the CLI sends through APNs and prints what it answered", { skip }, async () => {
  const o = await throwaway();
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const env = { PATH: process.env.PATH ?? "", APNS_KEY_ID: o.keyId, APNS_TEAM_ID: o.teamId, APNS_PRIVATE_KEY: o.privateKey, APNS_BUNDLE_ID: o.topic };
  const child = spawn(process.execPath, [cli, "send", "--apns", device.token, "--apns-env", "sandbox"], { env });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  assert.equal(code, 1, stderr);
  const result = JSON.parse(stdout) as { status: number; reason: string; config: boolean };
  assert.deepEqual([result.status, result.reason, result.config], [403, "InvalidProviderToken", true]);
  assert.match(stderr, /Something on our side is wrong/);
});
