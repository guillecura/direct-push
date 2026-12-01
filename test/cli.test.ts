import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { b64url, fromB64url } from "../src/senders/base64.ts";
import { decrypt, subscription } from "./fixtures.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** Runs the command as `npx direct-push` would, with only the environment given (none of this machine's). */
function run(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** The pair works: it imports as a P-256 key and what it signs verifies with the public half. */
async function works(publicKey: string, privateKey: string) {
  const point = fromB64url(publicKey);
  assert.equal(point.length, 65);
  assert.equal(point[0], 4, "an uncompressed point, what the browser's applicationServerKey takes");
  assert.equal(fromB64url(privateKey).length, 32);
  const jwk = { kty: "EC", crv: "P-256", x: b64url(point.slice(1, 33)), y: b64url(point.slice(33)) };
  const signer = await crypto.subtle.importKey("jwk", { ...jwk, d: privateKey }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const verifier = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const data = new TextEncoder().encode("vapid");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, data);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifier, signature, data));
}

test("vapid-keys prints a new working pair as two env lines, the advice on stderr", async () => {
  const a = await run(["vapid-keys"]);
  assert.equal(a.code, 0, a.stderr);
  const lines = a.stdout.trim().split("\n");
  assert.equal(lines.length, 2, "stdout is the keys and nothing else: `>> .env` works");
  const [pub, priv] = lines.map((l) => /^VAPID_(?:PUBLIC|PRIVATE)_KEY=([A-Za-z0-9_-]+)$/.exec(l)?.[1]);
  assert.ok(lines[0]!.startsWith("VAPID_PUBLIC_KEY=") && lines[1]!.startsWith("VAPID_PRIVATE_KEY="));
  await works(pub!, priv!);
  assert.match(a.stderr, /VAPID_SUBJECT/);

  const b = await run(["vapid-keys", "--json"]);
  assert.equal(b.code, 0);
  const keys = JSON.parse(b.stdout) as { publicKey: string; privateKey: string };
  assert.deepEqual(Object.keys(keys), ["publicKey", "privateKey"]);
  await works(keys.publicKey, keys.privateKey);
  assert.notEqual(keys.publicKey, pub, "a new pair every time");
});

test("--help, an unknown command, an unknown flag", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /direct-push vapid-keys/);
  assert.match(help.stdout, /direct-push send/);
  const none = await run([]);
  assert.equal(none.code, 1);
  assert.match(none.stdout, /direct-push send/);
  const unknown = await run(["launch"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown command: launch/);
  const flag = await run(["send", "--nope"]);
  assert.equal(flag.code, 1);
  assert.match(flag.stderr, /--nope/);
});

test("send says what is missing: a platform not configured, two devices, data that isn't an object", async () => {
  const fcm = await run(["send", "--fcm", "token"]);
  assert.equal(fcm.code, 1);
  assert.match(fcm.stderr, /FCM is not configured: set FCM_SERVICE_ACCOUNT/);
  assert.equal(fcm.stdout, "");
  const apns = await run(["send", "--apns", "ab".repeat(32)]);
  assert.match(apns.stderr, /APNs is not configured: set APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY and APNS_BUNDLE_ID/);
  const two = await run(["send", "--fcm", "a", "--apns", "b"]);
  assert.equal(two.code, 1);
  assert.match(two.stderr, /send takes one device/);
  const data = await run(["send", "--fcm", "a", "--data", "[1]"]);
  assert.match(data.stderr, /--data is a JSON object/);
  const wrong = await run(["send", "--fcm", "a"], { FCM_SERVICE_ACCOUNT: "not json" });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /service account is not JSON/);
});

test("send --web pushes to the subscription with the keys from --env-file, and prints the result", async (t) => {
  const sub = await subscription();
  const received: { headers: Record<string, string | string[] | undefined>; body: Buffer }[] = [];
  const pushService = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201, { location: "https://push.example/m/1" }).end();
    });
  });
  await new Promise<void>((resolve) => pushService.listen(0, "127.0.0.1", resolve));
  t.after(() => pushService.close());
  const endpoint = `http://127.0.0.1:${(pushService.address() as AddressInfo).port}/send/abc`;

  const keys = JSON.parse((await run(["vapid-keys", "--json"])).stdout) as { publicKey: string; privateKey: string };
  const dir = mkdtempSync(join(tmpdir(), "direct-push-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, ".env");
  writeFileSync(envFile, `VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\nVAPID_SUBJECT=mailto:team@example.com\n`);

  // As the browser hands it over: subscription.toJSON().
  const browser = { endpoint, expirationTime: null, keys: { p256dh: sub.device.p256dh, auth: sub.device.auth } };
  const r = await run(["send", "--web", JSON.stringify(browser), "--title", "Hola", "--data", '{"type":"test","n":1}', "--url", "/inbox", "--env-file", envFile]);
  assert.equal(r.code, 0, r.stderr);
  const result = JSON.parse(r.stdout) as { ok: boolean; status: number; id: string };
  assert.deepEqual([result.ok, result.status, result.id], [true, 201, "https://push.example/m/1"]);
  assert.match(r.stderr, /^Sent/);

  assert.equal(received.length, 1);
  const got = received[0]!;
  assert.equal(got.headers["content-encoding"], "aes128gcm");
  assert.match(String(got.headers.authorization), new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${keys.publicKey}$`));
  const read = await decrypt(new Uint8Array(got.body), sub.uaPublic, sub.uaPrivate, sub.auth);
  assert.deepEqual(JSON.parse(read.text), { title: "Hola", data: { type: "test", n: 1, url: "/inbox" }, url: "/inbox" });
});
