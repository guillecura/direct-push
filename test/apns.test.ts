import { test } from "node:test";
import assert from "node:assert/strict";
import { apns, appleReferenceDate, type ApnsOptions, type Device } from "../src/index.ts";
import { base64 } from "../src/senders/base64.ts";
import { decodeJwt, fakeFetch, hang, hexToken, json, p8, type Call } from "./fixtures.ts";

const TEAM = "TEAM123456";
const KEY = "KEY1234567";
const TOPIC = "com.example.app";

/** An APNs sender against a fake APNs: `answer` decides per request (the env is in the host). */
async function setup(answer: (call: Call, env: "production" | "sandbox", signal: AbortSignal | null) => Response | Promise<Response>, extra: Partial<ApnsOptions> = {}) {
  const key = await p8();
  const net = fakeFetch((call, signal) => answer(call, call.url.includes("api.sandbox.push.apple.com") ? "sandbox" : "production", signal));
  const sender = apns({ keyId: KEY, teamId: TEAM, privateKey: key.pem, topic: TOPIC, fetch: net.fetch, ...extra });
  return { sender, net, key };
}

const ok = () => new Response(null, { status: 200, headers: { "apns-id": "11111111-2222-3333-4444-555555555555" } });
const reason = (status: number, r: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  json({ reason: r, ...extra }, status, headers);
const device = (c = "a", env?: "production" | "sandbox" | null): Device => ({ platform: "apns", token: hexToken(c), env });

test("the provider token is an ES256 JWT for the key and the team, signed r||s, that verifies with the key", async () => {
  const { sender, net, key } = await setup(() => ok());
  const r = await sender.send(device("a", "production"), { title: "Hi" });
  assert.equal(r.ok, true);
  const auth = net.calls[0]!.headers.authorization!;
  assert.match(auth, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  const jwt = decodeJwt(auth.slice("bearer ".length));
  assert.deepEqual(jwt.header, { alg: "ES256", kid: KEY });
  assert.equal(jwt.claims.iss, TEAM);
  assert.ok(Math.abs(jwt.claims.iat - Date.now() / 1000) < 5);
  assert.equal(jwt.signature.length, 64, "IEEE P1363, not DER");
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key.publicKey, jwt.signature, jwt.input));
});

test("one provider token per sender, signed once however many sends ask for it at the same time", async () => {
  const { sender, net, key } = await setup(() => ok());
  const devices = Array.from({ length: 20 }, (_, i) => device(String.fromCharCode(97 + (i % 6)), "production"));
  const results = await Promise.all(devices.map((d) => sender.send(d, { title: "Hi" })));
  assert.ok(results.every((r) => r.ok));
  // ECDSA signatures are randomized: twenty identical tokens were one signing.
  assert.equal(new Set(net.calls.map((c) => c.headers.authorization)).size, 1);

  // Another sender (another app in the same process) has a cache of its own.
  const other = fakeFetch(() => ok());
  const second = apns({ keyId: KEY, teamId: TEAM, privateKey: key.pem, topic: "com.example.other", fetch: other.fetch });
  await second.send(device("a", "production"), { title: "Hi" });
  assert.notEqual(other.calls[0]!.headers.authorization, net.calls[0]!.headers.authorization);
});

test("the provider token is kept 50 minutes, then signed again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  const { sender, net } = await setup(() => ok());
  await sender.send(device("a", "production"), { title: "1" });
  t.mock.timers.tick(49 * 60 * 1000);
  await sender.send(device("a", "production"), { title: "2" });
  t.mock.timers.tick(2 * 60 * 1000);
  await sender.send(device("a", "production"), { title: "3" });
  const [a, b, c] = net.calls.map((x) => x.headers.authorization);
  assert.equal(a, b);
  assert.notEqual(b, c);
  assert.equal(decodeJwt(c!.slice(7)).claims.iat, Date.parse("2026-11-30T12:51:00Z") / 1000);
});

test("ExpiredProviderToken drops the token and sends once more with a new one; twice is our side", async () => {
  let n = 0;
  const { sender, net } = await setup(() => (n++ === 0 ? reason(403, "ExpiredProviderToken") : ok()));
  const r = await sender.send(device("a", "production"), { title: "Hi" });
  assert.equal(r.ok, true);
  assert.equal(net.calls.length, 2);
  assert.notEqual(net.calls[0]!.headers.authorization, net.calls[1]!.headers.authorization);

  const always = await setup(() => reason(403, "ExpiredProviderToken"));
  const again = await always.sender.send(device("a", "production"), { title: "Hi" });
  assert.equal(always.net.calls.length, 2, "retried once, not forever");
  assert.deepEqual([again.ok, again.dead, again.config, again.retryable], [false, false, true, false]);
});

test("a device of unknown environment is tried in the default, then the other on BadDeviceToken, and the result says which took it", async () => {
  const { sender, net } = await setup((_, env) => (env === "production" ? reason(400, "BadDeviceToken") : ok()));
  const r = await sender.send(device("b", null), { title: "Hi" });
  assert.equal(r.ok, true);
  assert.equal(r.env, "sandbox");
  assert.deepEqual(net.calls.map((c) => new URL(c.url).host), ["api.push.apple.com", "api.sandbox.push.apple.com"]);
  assert.equal(net.calls[1]!.url, `https://api.sandbox.push.apple.com/3/device/${hexToken("b")}`);

  // Unknown and taken at the first try: that environment is still worth storing.
  const first = await setup(() => ok());
  assert.equal((await first.sender.send(device("b"), { title: "Hi" })).env, "production");
  // Known and right: one request, nothing to store.
  const known = await setup(() => ok());
  const k = await known.sender.send(device("b", "production"), { title: "Hi" });
  assert.equal(k.env, undefined);
  assert.equal(known.net.calls.length, 1);
});

test("a device labelled production with a sandbox token is tried in the sandbox too, not deleted", async () => {
  const { sender, net } = await setup((_, env) => (env === "production" ? reason(400, "BadDeviceToken") : ok()));
  const r = await sender.send(device("c", "production"), { title: "Hi" });
  assert.deepEqual([r.ok, r.dead, r.env], [true, false, "sandbox"]);
  assert.equal(net.calls.length, 2);
});

test("the sender's default environment is where an unknown device goes first", async () => {
  const { sender, net } = await setup(() => ok(), { env: "sandbox" });
  const r = await sender.send(device("a"), { title: "Hi" });
  assert.equal(r.env, "sandbox");
  assert.equal(new URL(net.calls[0]!.url).host, "api.sandbox.push.apple.com");
});

test("BadDeviceToken in both environments is dead, with no environment to store", async () => {
  const { sender, net } = await setup(() => reason(400, "BadDeviceToken"));
  const r = await sender.send(device("d", "sandbox"), { title: "Hi" });
  assert.deepEqual([r.ok, r.dead, r.config, r.retryable, r.env, r.reason], [false, true, false, false, undefined, "BadDeviceToken"]);
  assert.equal(net.calls.length, 2);
});

test("410 is dead, with the time the token stopped being valid", async () => {
  const { sender } = await setup(() => reason(410, "Unregistered", { timestamp: 1764500000000 }));
  const r = await sender.send(device("e", "production"), { title: "Hi" });
  assert.deepEqual([r.ok, r.dead, r.status, r.invalidSince, r.reason], [false, true, 410, 1764500000000, "Unregistered"]);
  const expired = await (await setup(() => reason(410, "ExpiredToken"))).sender.send(device("e", "production"), { title: "Hi" });
  assert.equal(expired.dead, true);
});

test("DeviceTokenNotForTopic is dead for the one device (createPush's breaker decides when it is many)", async () => {
  const { sender, net } = await setup(() => reason(400, "DeviceTokenNotForTopic"));
  const r = await sender.send(device("f"), { title: "Hi" });
  assert.deepEqual([r.dead, r.config, r.env], [true, false, "production"]);
  assert.equal(net.calls.length, 1, "not a reason to try the other environment");
});

test("429, 500, 503, the network and the timeout are worth another try, honouring Retry-After", async () => {
  for (const [status, r] of [[429, "TooManyRequests"], [429, "TooManyProviderTokenUpdates"], [500, "InternalServerError"], [503, "ServiceUnavailable"]] as const) {
    const { sender, net } = await setup(() => reason(status, r, {}, { "retry-after": "120" }));
    const res = await sender.send(device("a"), { title: "Hi" });
    assert.deepEqual([res.ok, res.dead, res.retryable, res.config, res.status, res.reason, res.retryAfter], [false, false, true, false, status, r, 120]);
    assert.equal(net.calls.length, 1);
  }
  const down = await setup(() => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
  });
  const n = await down.sender.send(device("a"), { title: "Hi" });
  assert.deepEqual([n.status, n.retryable, n.dead, n.config], [0, true, false, false]);
  assert.match(n.reason!, /^network: fetch failed \(ECONNREFUSED\)/);

  const slow = await setup((_, __, signal) => hang(signal), { timeoutMs: 30 });
  const s = await slow.sender.send(device("a"), { title: "Hi" });
  assert.deepEqual([s.status, s.retryable, s.dead], [0, true, false]);
  assert.match(s.reason!, /^timeout/);
});

test("a key, team or topic that doesn't match is our side: config, never dead, never the other environment", async () => {
  for (const [status, r] of [
    [403, "InvalidProviderToken"], [403, "MissingProviderToken"], [400, "BadTopic"], [400, "MissingTopic"],
    [400, "TopicDisallowed"], [403, "BadCertificate"], [403, "BadCertificateEnvironment"], [403, "Forbidden"],
    [400, "BadCollapseId"], [400, "BadPriority"], [400, "InvalidPushType"], [404, "BadPath"],
  ] as const) {
    const { sender, net } = await setup(() => reason(status, r));
    const res = await sender.send(device("a"), { title: "Hi" });
    assert.deepEqual([res.config, res.dead, res.retryable, res.reason, res.env], [true, false, false, r, undefined], r);
    assert.equal(net.calls.length, 1);
  }
});

test("a payload over 4 KB is refused before it is sent (5 KB for VoIP), as APNs' own 413 is", async () => {
  const { sender, net } = await setup(() => ok());
  const big = { title: "x", data: { blob: "y".repeat(4100) } };
  const r = await sender.send(device("a"), big);
  assert.deepEqual([r.ok, r.status, r.reason, r.dead, r.config, r.retryable], [false, 413, "PayloadTooLarge", false, false, false]);
  assert.equal(net.calls.length, 0);

  const voip = await sender.send(device("a"), { data: { blob: "y".repeat(4100) }, apns: { pushType: "voip" } });
  assert.equal(voip.ok, true);
  assert.equal(net.calls[0]!.headers["apns-topic"], `${TOPIC}.voip`);

  const refused = await (await setup(() => reason(413, "PayloadTooLarge"))).sender.send(device("a"), { title: "x" });
  assert.deepEqual([refused.dead, refused.config, refused.retryable], [false, false, false]);
});

test("the headers: the token, topic, push type, priority, an expiration a day out unless given, the collapse id", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  const { sender, net } = await setup(() => ok());
  const r = await sender.send(device("a", "production"), { title: "Hi", collapseId: "chat-42" });
  assert.equal(r.id, "11111111-2222-3333-4444-555555555555");
  const h = net.calls[0]!.headers;
  assert.equal(net.calls[0]!.method, "POST");
  assert.equal(h["apns-topic"], TOPIC);
  assert.equal(h["apns-push-type"], "alert");
  assert.equal(h["apns-priority"], "10");
  assert.equal(h["apns-expiration"], String(Date.parse("2026-12-01T12:00:00Z") / 1000));
  assert.equal(h["apns-collapse-id"], "chat-42");
  assert.equal(h["content-type"], "application/json");

  await sender.send(device("a", "production"), {
    title: "Later",
    priority: "normal",
    expiresAt: new Date("2026-11-30T13:00:00Z"),
    collapseId: "x".repeat(100),
  });
  const later = net.calls[1]!.headers;
  assert.equal(later["apns-priority"], "5");
  assert.equal(later["apns-expiration"], String(Date.parse("2026-11-30T13:00:00Z") / 1000));
  assert.ok(new TextEncoder().encode(later["apns-collapse-id"]).length <= 64);
  await sender.send(device("a", "production"), { title: "Again", collapseId: "x".repeat(100) });
  assert.equal(net.calls[2]!.headers["apns-collapse-id"], later["apns-collapse-id"], "the same long id, the same short one");
});

test("a Live Activity goes to the bundle's liveactivity topic, with the aps it was given and Apple's reference dates", async () => {
  const { sender, net } = await setup(() => ok());
  const endsAt = new Date("2026-11-30T14:00:00Z");
  await sender.send(device("a", "production"), {
    apns: {
      pushType: "liveactivity",
      aps: { timestamp: 1764511200, event: "update", "content-state": { endsAt: appleReferenceDate(endsAt) }, "stale-date": endsAt.getTime() / 1000 },
    },
  });
  const call = net.calls[0]!;
  assert.equal(call.headers["apns-topic"], `${TOPIC}.push-type.liveactivity`);
  assert.equal(call.headers["apns-push-type"], "liveactivity");
  assert.equal(call.headers["apns-priority"], "10");
  assert.deepEqual(call.json, {
    aps: {
      timestamp: 1764511200,
      event: "update",
      // Seconds since 2001 inside content-state (Swift's Date), UNIX seconds next to it.
      "content-state": { endsAt: (Date.UTC(2026, 10, 30, 14) - Date.UTC(2001, 0, 1)) / 1000 },
      "stale-date": Date.UTC(2026, 10, 30, 14) / 1000,
    },
  });
});

test("a silent push wakes the app and shows nothing: background, priority 5, content-available, the data next to aps", async () => {
  const { sender, net } = await setup(() => ok());
  await sender.send(device("a", "production"), { silent: true, title: "ignored", data: { type: "sync", post_id: "p1", thread_id: null } });
  const call = net.calls[0]!;
  assert.equal(call.headers["apns-push-type"], "background");
  assert.equal(call.headers["apns-priority"], "5");
  assert.deepEqual(call.json, { aps: { "content-available": 1 }, type: "sync", post_id: "p1" });
});

test("a key that won't load is our side, and nothing is sent", async () => {
  const net = fakeFetch(() => ok());
  const sender = apns({ keyId: KEY, teamId: TEAM, privateKey: "-----BEGIN PRIVATE KEY-----\nbm90IGEga2V5\n-----END PRIVATE KEY-----", topic: TOPIC, fetch: net.fetch });
  const r = await sender.send(device("a"), { title: "Hi" });
  assert.deepEqual([r.ok, r.config, r.dead, r.retryable, r.status], [false, true, false, false, 0]);
  assert.match(r.reason!, /ES256 private key/);
  assert.equal(net.calls.length, 0);
  assert.throws(() => apns({ keyId: "", teamId: TEAM, privateKey: "x", topic: TOPIC }), /keyId is required/);
});

test("the .p8 is taken as it is kept: with its newlines written as \\n, or base64 of the whole file", async () => {
  const key = await p8();
  for (const privateKey of [key.pem.replace(/\n/g, "\\n"), base64(key.pem)]) {
    const net = fakeFetch(() => ok());
    const sender = apns({ keyId: KEY, teamId: TEAM, privateKey, topic: TOPIC, fetch: net.fetch });
    assert.equal((await sender.send(device("a", "production"), { title: "Hi" })).ok, true);
    const jwt = decodeJwt(net.calls[0]!.headers.authorization!.slice(7));
    assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key.publicKey, jwt.signature, jwt.input));
  }
});

test("a sender only takes its own platform's devices", async () => {
  const { sender, net } = await setup(() => ok());
  const r = await sender.send({ platform: "fcm", token: "x" }, { title: "Hi" });
  assert.deepEqual([r.skipped, r.status, r.reason], [true, -1, "wrong-platform"]);
  assert.equal(net.calls.length, 0);
});
