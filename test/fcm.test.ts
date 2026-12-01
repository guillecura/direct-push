import { test } from "node:test";
import assert from "node:assert/strict";
import { fcm, fcmData, fcmMessage, type FcmOptions } from "../src/index.ts";
import { base64 } from "../src/senders/base64.ts";
import { decodeJwt, fakeFetch, hang, json, serviceAccount, type Call } from "./fixtures.ts";

const OAUTH = "https://oauth2.googleapis.com/token";
const SEND = "https://fcm.googleapis.com/v1/projects/app-test/messages:send";
const device = (token = "fcm-token") => ({ platform: "fcm" as const, token });

/** An FCM sender against fake Google: `oauth` answers the token exchange, `send` each message. */
async function setup(
  send: (call: Call, signal: AbortSignal | null) => Response | Promise<Response> = () => json({ name: "projects/app-test/messages/1" }),
  oauth: (call: Call, n: number, signal: AbortSignal | null) => Response | Promise<Response> = (_, n) => json({ access_token: `ya29.token-${n}`, expires_in: 3600 }),
  extra: Partial<FcmOptions> = {},
) {
  const sa = await serviceAccount();
  let exchanges = 0;
  const net = fakeFetch((call, signal) => (call.url === OAUTH ? oauth(call, ++exchanges, signal) : send(call, signal)));
  const sender = fcm({ serviceAccount: sa.account, fetch: net.fetch, ...extra });
  return { sender, net, sa, exchanges: () => exchanges, sends: () => net.calls.filter((c) => c.url === SEND) };
}

const error = (status: number, code: string, message = "", details: unknown[] = []) =>
  json({ error: { code: status, status: code, message, details } }, status);

test("fcmData keeps strings and writes other values as JSON, skipping empty ones", () => {
  assert.deepEqual(fcmData({ type: "wishlist_price", n: 2, ok: true, nested: { a: 1 }, none: null, gone: undefined }), {
    type: "wishlist_price", n: "2", ok: "true", nested: '{"a":1}',
  });
});

test("fcmMessage carries the notification, the routing data and high priority", () => {
  const m = fcmMessage("tok", { title: "Title", body: "Body", data: { type: "reminder", post_id: "p1" } });
  assert.equal(m.token, "tok");
  assert.deepEqual(m.notification, { title: "Title", body: "Body" });
  assert.deepEqual(m.data, { type: "reminder", post_id: "p1" });
  assert.equal(m.android.priority, "HIGH");
  assert.deepEqual(m.android.notification, { sound: "default" });
});

test("the token exchange: an RS256 JWT for the service account, scope firebase.messaging, verifiable with its key", async () => {
  const { sender, net, sa } = await setup();
  const r = await sender.send(device(), { title: "Hi" });
  assert.deepEqual([r.ok, r.status, r.id], [true, 200, "projects/app-test/messages/1"]);
  const exchange = net.calls[0]!;
  assert.equal(exchange.url, OAUTH);
  assert.equal(exchange.headers["content-type"], "application/x-www-form-urlencoded");
  const form = new URLSearchParams(String(exchange.body));
  assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const jwt = decodeJwt(form.get("assertion")!);
  assert.deepEqual(jwt.header, { alg: "RS256", typ: "JWT" });
  assert.equal(jwt.claims.iss, sa.account.client_email);
  assert.equal(jwt.claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
  assert.equal(jwt.claims.aud, OAUTH);
  assert.equal(jwt.claims.exp - jwt.claims.iat, 3600);
  assert.ok(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", sa.publicKey, jwt.signature, jwt.input));

  const send = net.calls[1]!;
  assert.equal(send.url, SEND);
  assert.equal(send.headers.authorization, "Bearer ya29.token-1");
  assert.equal(send.headers["content-type"], "application/json");
  assert.deepEqual((send.json as { message: unknown }).message, fcmMessage("fcm-token", { title: "Hi" }, Date.now()));
});

test("one access token per sender, asked for once however many sends need it at the same time", async () => {
  const { sender, exchanges, sends } = await setup(undefined, async (_, n) => {
    await new Promise((r) => setTimeout(r, 10));
    return json({ access_token: `ya29.token-${n}`, expires_in: 3600 });
  });
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => sender.send(device(`t${i}`), { title: "Hi" })));
  assert.ok(results.every((r) => r.ok));
  assert.equal(exchanges(), 1);
  assert.ok(sends().every((c) => c.headers.authorization === "Bearer ya29.token-1"));
});

test("the access token is renewed five minutes before it ends", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  const { sender, exchanges } = await setup();
  await sender.send(device(), { title: "1" });
  t.mock.timers.tick(54 * 60 * 1000);
  await sender.send(device(), { title: "2" });
  assert.equal(exchanges(), 1);
  t.mock.timers.tick(2 * 60 * 1000);
  await sender.send(device(), { title: "3" });
  assert.equal(exchanges(), 2);
});

test("a 401 drops the access token and sends once more with a new one; twice is our side", async () => {
  let n = 0;
  const { sender, exchanges, sends } = await setup(() => (n++ === 0 ? error(401, "UNAUTHENTICATED", "Request had invalid authentication credentials.") : json({ name: "projects/app-test/messages/2" })));
  const r = await sender.send(device(), { title: "Hi" });
  assert.equal(r.ok, true);
  assert.equal(exchanges(), 2);
  assert.deepEqual(sends().map((c) => c.headers.authorization), ["Bearer ya29.token-1", "Bearer ya29.token-2"]);

  const always = await setup(() => error(401, "UNAUTHENTICATED"));
  const again = await always.sender.send(device(), { title: "Hi" });
  assert.equal(always.sends().length, 2);
  assert.deepEqual([again.config, again.dead, again.retryable, again.status], [true, false, false, 401]);
});

test("a token exchange Google refuses is our side; one it can't answer now is worth another try", async () => {
  const refused = await setup(undefined, () => json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400));
  const r = await refused.sender.send(device(), { title: "Hi" });
  assert.deepEqual([r.ok, r.config, r.retryable, r.dead, r.status], [false, true, false, false, 0]);
  assert.match(r.reason!, /oauth 400: Invalid JWT Signature/);
  assert.equal(refused.sends().length, 0);
  // Remembered for a moment: the next device doesn't ask Google again.
  await refused.sender.send(device("other"), { title: "Hi" });
  assert.equal(refused.exchanges(), 1);

  const busy = await setup(undefined, () => json({ error: "backend_error" }, 503));
  const b = await busy.sender.send(device(), { title: "Hi" });
  assert.deepEqual([b.retryable, b.config, b.dead], [true, false, false]);
});

test("UNREGISTERED and a token that never was one are dead; a 404 without UNREGISTERED is a wrong project, not a dead token", async () => {
  const gone = await (await setup(() => error(404, "NOT_FOUND", "Requested entity was not found.", [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }]))).sender.send(device(), { title: "Hi" });
  assert.deepEqual([gone.dead, gone.config, gone.status], [true, false, 404]);
  assert.match(gone.reason!, /^UNREGISTERED/);

  const invalid = await (await setup(() => error(400, "INVALID_ARGUMENT", "The registration token is not a valid FCM registration token"))).sender.send(device(), { title: "Hi" });
  assert.deepEqual([invalid.dead, invalid.config], [true, false]);

  const project = await (await setup(() => error(404, "NOT_FOUND", "Requested entity was not found."))).sender.send(device(), { title: "Hi" });
  assert.deepEqual([project.dead, project.config], [false, true]);

  const payload = await (await setup(() => error(400, "INVALID_ARGUMENT", "Invalid data payload key: from"))).sender.send(device(), { title: "Hi" });
  assert.deepEqual([payload.dead, payload.config], [false, true]);
  assert.equal(payload.reason, "INVALID_ARGUMENT: Invalid data payload key: from");
});

test("SENDER_ID_MISMATCH is dead for the one device (createPush's breaker decides when it is many)", async () => {
  const r = await (await setup(() => error(403, "PERMISSION_DENIED", "SenderId mismatch", [{ errorCode: "SENDER_ID_MISMATCH" }]))).sender.send(device(), { title: "Hi" });
  assert.deepEqual([r.dead, r.config, r.status], [true, false, 403]);
  assert.match(r.reason!, /^SENDER_ID_MISMATCH/);
});

test("429 and 5xx are worth another try, honouring Retry-After; so are the network and the timeouts", async () => {
  for (const [status, code] of [[429, "RESOURCE_EXHAUSTED"], [500, "INTERNAL"], [503, "UNAVAILABLE"]] as const) {
    const { sender } = await setup(() => json({ error: { status: code, details: status === 429 ? [{ errorCode: "QUOTA_EXCEEDED" }] : [] } }, status, { "retry-after": "30" }));
    const r = await sender.send(device(), { title: "Hi" });
    assert.deepEqual([r.retryable, r.dead, r.config, r.status, r.retryAfter], [true, false, false, status, 30], code);
  }
  const down = await setup(() => {
    throw new TypeError("fetch failed");
  });
  const n = await down.sender.send(device(), { title: "Hi" });
  assert.deepEqual([n.status, n.retryable, n.dead, n.config, n.reason], [0, true, false, false, "network: fetch failed"]);

  const slowSend = await setup((_, signal) => hang(signal), undefined, { timeoutMs: 30 });
  const a = await slowSend.sender.send(device(), { title: "Hi" });
  assert.deepEqual([a.status, a.retryable], [0, true]);
  assert.match(a.reason!, /^timeout/);

  const slowOauth = await setup(undefined, (_, __, signal) => hang(signal), { timeoutMs: 30 });
  const b = await slowOauth.sender.send(device(), { title: "Hi" });
  assert.deepEqual([b.status, b.retryable], [0, true]);
  assert.match(b.reason!, /^timeout/);
});

test("a silent message is data only: no notification block, high priority, the data as strings", async () => {
  const { sender, sends } = await setup();
  await sender.send(device("tok"), { silent: true, title: "ignored", data: { type: "sync", post_id: "p1", n: 3 } });
  const m = (sends()[0]!.json as { message: Record<string, unknown> }).message;
  assert.equal("notification" in m, false);
  assert.deepEqual(m.data, { type: "sync", post_id: "p1", n: "3" });
  assert.equal((m.android as { priority: string }).priority, "HIGH");
  assert.equal("notification" in (m.android as object), false);
});

test("the Android block: priority, a TTL from expiresAt, collapse key and tag, channel, sound, image, badge, and the raw overrides last", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  const m = fcmMessage("tok", {
    title: "T",
    body: "B",
    data: { type: "comment", post_id: "p1" },
    priority: "normal",
    expiresAt: now + 90 * 60 * 1000,
    collapseId: "post-p1",
    threadId: "p1",
    channelId: "comments",
    image: "https://example.com/a.png",
    badge: 3,
    fcm: { android: { notification: { color: "#112233" }, direct_boot_ok: true }, data: { extra: "1" } },
  }, now);
  assert.deepEqual(m, {
    token: "tok",
    notification: { title: "T", body: "B" },
    data: { type: "comment", post_id: "p1", extra: "1" },
    android: {
      priority: "NORMAL",
      ttl: "5400s",
      // The key replaces a message still waiting at FCM; the tag, the one already in the tray.
      collapse_key: "post-p1",
      notification: { sound: "default", channel_id: "comments", image: "https://example.com/a.png", notification_count: 3, tag: "post-p1", color: "#112233" },
      direct_boot_ok: true,
    },
  });
  // No collapse id, no tag: the thread id is never one (a tag replaces, it doesn't group). Silent: nothing to tag.
  assert.equal("tag" in (fcmMessage("t", { title: "x", threadId: "p1" }).android.notification as Record<string, unknown>), false);
  assert.deepEqual(fcmMessage("t", { silent: true, collapseId: "c", data: { a: 1 } }).android, { priority: "HIGH", ttl: "86400s", collapse_key: "c" });
  // A quiet alert has no sound; a TTL never passes FCM's four weeks; a day unless given.
  assert.equal((fcmMessage("t", { title: "q", sound: null }).android.notification as Record<string, unknown>).sound, undefined);
  assert.equal(fcmMessage("t", { title: "x", expiresAt: now + 90 * 24 * 3600 * 1000 }, now).android.ttl, "2419200s");
  assert.equal(fcmMessage("t", { title: "x" }, now).android.ttl, "86400s");
  assert.equal(fcmMessage("t", { title: "x", expiresAt: now - 1000 }, now).android.ttl, "0s");
});

test("a message over 4 KB is refused before it is sent", async () => {
  const { sender, net } = await setup();
  const r = await sender.send(device(), { title: "x", data: { blob: "y".repeat(4100) } });
  assert.deepEqual([r.status, r.reason, r.dead, r.config, r.retryable], [413, "PayloadTooLarge", false, false, false]);
  assert.equal(net.calls.length, 0);
});

test("the service account is taken as an object, its JSON, or base64 of it; one that isn't is refused at once", async () => {
  const sa = await serviceAccount();
  for (const serviceAccountInput of [JSON.stringify(sa.account), base64(JSON.stringify(sa.account))]) {
    const net = fakeFetch((call) => (call.url === OAUTH ? json({ access_token: "a", expires_in: 3600 }) : json({ name: "n" })));
    const r = await fcm({ serviceAccount: serviceAccountInput, fetch: net.fetch }).send(device(), { title: "Hi" });
    assert.equal(r.ok, true);
  }
  assert.throws(() => fcm({ serviceAccount: "not json" }), /not JSON/);
  assert.throws(() => fcm({ serviceAccount: { project_id: "p" } as never }), /project_id, client_email and private_key/);
});
