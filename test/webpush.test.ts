import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { MAX_PLAINTEXT, PUSH_SERVICES, generateVapidKeys, isPushService, webHeaders, webPayload, webPush, type WebPushOptions } from "../src/index.ts";
import { b64url, fromB64url, utf8 } from "../src/senders/base64.ts";
import { encrypt, vapidAuthorization } from "../src/senders/webpush.ts";
import { decodeJwt, decrypt, fakeFetch, hang, subscription, vapid, type Call } from "./fixtures.ts";

// RFC 8291, Appendix A: the example message, with its keys and salt.
const rfc = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  // The body is the header followed by the ciphertext; the RFC writes each in base64url on its own.
  header: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  ciphertext: "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ",
};

async function setup(answer: (call: Call, signal: AbortSignal | null) => Response | Promise<Response> = () => new Response(null, { status: 201, headers: { location: "https://push.example/m/1" } }), extra: Partial<WebPushOptions> = {}) {
  const keys = await vapid();
  const net = fakeFetch(answer);
  const sender = webPush({ vapid: keys.keys, fetch: net.fetch, ...extra });
  return { sender, net, keys };
}

test("encrypt: matches the RFC 8291 example byte for byte", async () => {
  const body = await encrypt({ p256dh: rfc.uaPublic, auth: rfc.auth }, utf8(rfc.plaintext), {
    salt: fromB64url(rfc.salt),
    senderPrivate: fromB64url(rfc.asPrivate),
    senderPublic: fromB64url(rfc.asPublic),
  });
  assert.equal(b64url(body.slice(0, 86)), rfc.header);
  assert.equal(b64url(body.slice(86)), rfc.ciphertext);
  const read = await decrypt(body, fromB64url(rfc.uaPublic), fromB64url(rfc.uaPrivate), fromB64url(rfc.auth));
  assert.equal(read.text, rfc.plaintext);
});

test("encrypt: a fresh key and salt each time, and the browser can read it", async () => {
  const sub = await subscription();
  const payload = utf8(JSON.stringify(webPayload({ title: "Café ☕", body: "José commented: ¡qué bueno! 👍", data: { type: "comment", post_id: "p1" } })));
  const a = await encrypt(sub.device, payload);
  const b = await encrypt(sub.device, payload);
  assert.notEqual(b64url(a.slice(0, 16)), b64url(b.slice(0, 16)), "a new salt per message");
  assert.notEqual(b64url(a.slice(21, 86)), b64url(b.slice(21, 86)), "a new sender key per message");
  assert.equal(a[20], 65);
  const read = await decrypt(a, sub.uaPublic, sub.uaPrivate, sub.auth);
  assert.deepEqual([read.rs, read.delimiter], [4096, 2]);
  assert.deepEqual(JSON.parse(read.text), { title: "Café ☕", body: "José commented: ¡qué bueno! 👍", data: { type: "comment", post_id: "p1" } });
});

test("encrypt: the body fits the 4096 bytes every push service takes, so the plaintext is 3993 at most", async () => {
  assert.equal(MAX_PLAINTEXT, 3993);
  const fits = await encrypt({ p256dh: rfc.uaPublic, auth: rfc.auth }, new Uint8Array(MAX_PLAINTEXT));
  assert.equal(fits.length, 4096);
  await assert.rejects(encrypt({ p256dh: rfc.uaPublic, auth: rfc.auth }, new Uint8Array(MAX_PLAINTEXT + 1)), RangeError);
});

test("vapid: an ES256 JWT for the push service's origin, verifiable with the public key", async () => {
  const { keys, publicKey } = await vapid();
  const now = Date.UTC(2026, 9, 21, 12);
  const header = await vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc:def", keys, now);
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(header);
  assert.ok(m, header);
  assert.equal(m[2], keys.publicKey);
  const jwt = decodeJwt(m[1]!);
  assert.deepEqual(jwt.header, { typ: "JWT", alg: "ES256" });
  assert.deepEqual(jwt.claims, { aud: "https://fcm.googleapis.com", exp: now / 1000 + 12 * 3600, sub: "mailto:team@example.com" });
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, jwt.signature, jwt.input));
});

test("send: aes128gcm with VAPID for the endpoint's origin, TTL, Urgency and Topic, and the browser reads the payload", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  const { sender, net, keys } = await setup();
  const sub = await subscription("https://updates.push.services.mozilla.com/wpush/v2/abc");
  const r = await sender.send(sub.device, {
    title: "Café ☕",
    body: "José commented",
    data: { type: "comment", post_id: "p1", none: null },
    url: "/posts/p1",
    collapseId: "post:p1",
    image: "https://example.com/a.png",
    web: { icon: "/icon-192.png", badge: "/badge.png" },
    expiresAt: Date.parse("2026-11-30T13:00:00Z"),
  });
  assert.deepEqual([r.ok, r.status, r.id], [true, 201, "https://push.example/m/1"]);
  const call = net.calls[0]!;
  assert.equal(call.url, sub.device.endpoint);
  assert.equal(call.headers["content-encoding"], "aes128gcm");
  assert.equal(call.headers["content-type"], "application/octet-stream");
  assert.equal(call.headers.ttl, "3600");
  assert.equal(call.headers.urgency, "high");
  assert.match(call.headers.topic!, /^[A-Za-z0-9_-]{1,32}$/, "a Topic is 32 base64url characters at most");
  const auth = /^vapid t=([^,]+), k=(.+)$/.exec(call.headers.authorization!)!;
  assert.equal(auth[2], keys.keys.publicKey);
  assert.equal(decodeJwt(auth[1]!).claims.aud, "https://updates.push.services.mozilla.com");

  const body = call.body as Uint8Array;
  assert.equal(body[20], 65, "the aes128gcm header carries the sender key");
  const read = await decrypt(body, sub.uaPublic, sub.uaPrivate, sub.auth);
  assert.deepEqual(JSON.parse(read.text), {
    title: "Café ☕",
    body: "José commented",
    data: { type: "comment", post_id: "p1", url: "/posts/p1" },
    url: "/posts/p1",
    tag: "post:p1",
    icon: "/icon-192.png",
    badge: "/badge.png",
    image: "https://example.com/a.png",
  });
});

test("the VAPID token is signed once per push service and reused, not once per message", async () => {
  const { sender, net } = await setup();
  const a = await subscription("https://fcm.googleapis.com/fcm/send/a");
  const b = await subscription("https://fcm.googleapis.com/fcm/send/b");
  const c = await subscription("https://web.push.apple.com/c");
  await Promise.all([a, b, a, c].map((s) => sender.send(s.device, { title: "Hi" })));
  const byOrigin = (o: string) => new Set(net.calls.filter((x) => x.url.startsWith(o)).map((x) => x.headers.authorization));
  assert.equal(byOrigin("https://fcm.googleapis.com").size, 1);
  assert.equal(byOrigin("https://web.push.apple.com").size, 1);
  assert.notEqual([...byOrigin("https://fcm.googleapis.com")][0], [...byOrigin("https://web.push.apple.com")][0]);
});

test("404 and 410 are dead; 429 and 5xx again later with Retry-After; 400, 401 and a 403 about our JWT our side", async () => {
  const cases: [number, boolean, boolean, boolean][] = [
    // status, dead, retryable, config
    [404, true, false, false],
    [410, true, false, false],
    [403, false, false, true],
    [429, false, true, false],
    [500, false, true, false],
    [503, false, true, false],
    [400, false, false, true],
    [401, false, false, true],
    [413, false, false, false],
  ];
  for (const [status, dead, retryable, config] of cases) {
    const { sender } = await setup(() => new Response("push service says no", { status, headers: { "retry-after": "60" } }));
    const r = await sender.send((await subscription()).device, { title: "Hi" });
    assert.deepEqual([r.ok, r.status, r.dead, r.retryable, r.config, r.reason, r.retryAfter], [false, status, dead, retryable, config, "push service says no", 60], String(status));
  }
  const down = await setup(() => {
    throw new TypeError("fetch failed");
  });
  const n = await down.sender.send((await subscription()).device, { title: "Hi" });
  assert.deepEqual([n.status, n.retryable, n.dead], [0, true, false]);
  const slow = await setup((_, signal) => hang(signal), { timeoutMs: 30 });
  const s = await slow.sender.send((await subscription()).device, { title: "Hi" });
  assert.deepEqual([s.status, s.retryable], [0, true]);
});

test("a 403 is dead only when it says the subscription is another VAPID key's; Apple's 403s about our JWT are our side", async () => {
  const cases: [string, boolean][] = [
    // What the push service said, and whether the subscription is gone.
    ['{"reason":"VapidPkHashMismatch"}', true],
    ["the key in the authorization header does not correspond to the sender ID used to subscribe this user. Please ensure you use the correct sender ID and server key from the Firebase console.", true],
    ['{"reason":"BadJwtToken"}', false],
    ['{"reason":"BadVapidPublicKey"}', false],
    ['{"reason":"BadAuthorizationHeader"}', false],
    ["Forbidden", false],
    ["", false],
  ];
  for (const [body, dead] of cases) {
    const { sender } = await setup(() => new Response(body, { status: 403 }));
    const r = await sender.send((await subscription("https://web.push.apple.com/x")).device, { title: "Hi" });
    assert.deepEqual([r.status, r.dead, r.config, r.retryable], [403, dead, !dead, false], body);
  }
});

test("a redirect is never followed: the endpoint is the client's word, and a push service never redirects", async () => {
  const asked: RequestInit[] = [];
  const keys = await vapid();
  const sender = webPush({
    vapid: keys.keys,
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      asked.push(init!);
      return new Response("internal admin page", { status: 302, headers: { location: "http://127.0.0.1:9911/admin" } });
    }) as typeof fetch,
  });
  const r = await sender.send((await subscription("https://fcm.googleapis.com/fcm/send/x")).device, { title: "Hi" });
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.redirect, "manual");
  assert.deepEqual([r.ok, r.status, r.dead, r.retryable, r.config], [false, 302, false, false, false]);
  assert.match(r.reason!, /^Redirect/);
  assert.doesNotMatch(r.reason!, /admin/, "nothing of what the other end said");

  // A browser's fetch gives an opaque redirect instead.
  const opaque = webPush({ vapid: keys.keys, fetch: (async () => Object.defineProperty(new Response(null, { status: 200 }), "type", { value: "opaqueredirect" })) as typeof fetch });
  const o = await opaque.send((await subscription()).device, { title: "Hi" });
  assert.deepEqual([o.ok, o.dead, o.retryable], [false, false, false]);
});

test("a silent message is skipped: a browser can't take a push that shows nothing", async () => {
  const { sender, net } = await setup();
  const r = await sender.send((await subscription()).device, { silent: true, data: { type: "sync" } });
  assert.deepEqual([r.ok, r.skipped, r.status, r.reason, r.dead, r.config, r.retryable], [false, true, -1, "silent-not-supported", false, false, false]);
  assert.equal(net.calls.length, 0);
});

test("a payload that doesn't fit is refused before it is sent; a subscription whose keys are broken is dead", async () => {
  const { sender, net } = await setup();
  const big = await sender.send((await subscription()).device, { title: "x", body: "y".repeat(MAX_PLAINTEXT) });
  assert.deepEqual([big.status, big.reason, big.dead, big.config], [413, "PayloadTooLarge", false, false]);
  const sub = await subscription();
  const broken = await sender.send({ ...sub.device, p256dh: "AAAA" }, { title: "x" });
  assert.deepEqual([broken.dead, broken.status], [true, 400]);
  assert.match(broken.reason!, /^InvalidSubscription/);
  const badAuth = await sender.send({ ...sub.device, auth: b64url(new Uint8Array(8)) }, { title: "x" });
  assert.equal(badAuth.dead, true);
  assert.equal(net.calls.length, 0);
});

test("the VAPID keys are checked when the sender is made; generateVapidKeys makes a pair it takes", async () => {
  const pair = await generateVapidKeys();
  assert.equal(fromB64url(pair.publicKey).length, 65);
  assert.equal(fromB64url(pair.privateKey).length, 32);
  const net = fakeFetch(() => new Response(null, { status: 201 }));
  const sender = webPush({ vapid: { ...pair, subject: "https://example.com" }, fetch: net.fetch });
  assert.equal((await sender.send((await subscription()).device, { title: "Hi" })).ok, true);

  // Standard base64 with padding (what `openssl … | base64` prints) is taken, and goes out as RFC 8292's base64url.
  const standard = (b64: string) => `${b64.replace(/-/g, "+").replace(/_/g, "/")}${"=".repeat((4 - (b64.length % 4)) % 4)}`;
  const padded = webPush({ vapid: { publicKey: standard(pair.publicKey), privateKey: standard(pair.privateKey), subject: "mailto:a@b.c" }, fetch: net.fetch });
  assert.equal((await padded.send((await subscription()).device, { title: "Hi" })).ok, true);
  assert.equal(/, k=(.+)$/.exec(net.calls.at(-1)!.headers.authorization!)![1], pair.publicKey);

  assert.throws(() => webPush({ vapid: { ...pair, subject: "team@example.com" } }), /mailto: or https:/);
  assert.throws(() => webPush({ vapid: { ...pair, publicKey: pair.privateKey, subject: "mailto:a@b.c" } }), /public key/);
  assert.throws(() => webPush({ vapid: { ...pair, privateKey: pair.publicKey, subject: "mailto:a@b.c" } }), /private key/);
});

test("webHeaders: a day and high unless given, normal urgency, the TTL override, a long Topic hashed the same way each time", () => {
  const now = Date.parse("2026-11-30T12:00:00Z");
  assert.deepEqual(webHeaders({ title: "x" }, now), { ttl: "86400", urgency: "high" });
  assert.deepEqual(webHeaders({ priority: "normal", web: { ttl: 60 }, collapseId: "abc_DEF-1" }, now), { ttl: "60", urgency: "normal", topic: "abc_DEF-1" });
  const long = webHeaders({ collapseId: "a very long collapse id, with spaces and: colons" }, now).topic!;
  assert.match(long, /^[A-Za-z0-9_-]{1,32}$/);
  assert.equal(webHeaders({ collapseId: "a very long collapse id, with spaces and: colons" }, now).topic, long);
  assert.deepEqual(webPayload({ title: "q", sound: null, badge: 2, web: { tag: "t", requireInteraction: true } }), {
    title: "q", tag: "t", appBadge: 2, silent: true, requireInteraction: true,
  });
});

test("only the browsers' push services are sent to: an endpoint anyone could run is skipped, unless the app names its host", async () => {
  const { sender, net } = await setup();
  for (const endpoint of [
    "https://attacker.example/x",
    "https://fcm.googleapis.com.attacker.example/x",
    "https://notify.windows.com/w/?token=x",
    "https://evilweb.push.apple.com.example/x",
  ]) {
    const r = await sender.send((await subscription(endpoint)).device, { title: "Hi" });
    assert.deepEqual([r.ok, r.skipped, r.status, r.reason, r.dead, r.config, r.retryable], [false, true, -1, "unknown-push-service", false, false, false], endpoint);
  }
  assert.equal(net.calls.length, 0, "nothing went out");

  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/x",
    "https://updates.push.services.mozilla.com/wpush/v2/x",
    "https://web.push.apple.com/x",
    "https://wns2-par02p.notify.windows.com/w/?token=x",
  ]) {
    assert.equal((await sender.send((await subscription(endpoint)).device, { title: "Hi" })).ok, true, endpoint);
  }
  assert.equal(net.calls.length, 4);

  const own = await setup(undefined, { pushServices: [...PUSH_SERVICES, "push.example.com"] });
  assert.equal((await own.sender.send((await subscription("https://push.example.com/x")).device, { title: "Hi" })).ok, true);
  assert.equal((await own.sender.send((await subscription("https://other.example.com/x")).device, { title: "Hi" })).reason, "unknown-push-service");

  assert.equal(isPushService("https://WEB.push.apple.com/x"), true, "names in any case");
  assert.equal(isPushService("https://push.apple.com/x"), false, "a wildcard is a name under it, not the name itself");
  assert.equal(isPushService("not a url"), false);
  assert.equal(isPushService("https://a.example.com/x", ["*.example.com"]), true);
});

test("of an answer only its start is read: an endless body, or a small one that unpacks to megabytes, is let go", { timeout: 10_000 }, async () => {
  const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
  let pulled = 0;
  let cancelled = false;
  // As good as endless: 16 MB, so a sender that reads it all fails here instead of never ending.
  const endless = () =>
    new ReadableStream<Uint8Array>({
      pull(c) {
        if (pulled >= 16 * 1024 * 1024) return c.close();
        pulled += chunk.length;
        c.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
  const { sender } = await setup(() => new Response(endless(), { status: 500 }));
  const r = await sender.send((await subscription()).device, { title: "Hi" });
  assert.deepEqual([r.status, r.retryable, r.reason!.length], [500, true, 200]);
  assert.ok(pulled <= 4 * chunk.length, `read ${pulled} bytes of an endless body`);
  assert.ok(cancelled, "and the rest is cancelled");

  // fetch unpacks gzip as it reads: 64 MB of it, 64 KB on the wire (the size of it is the sender's to choose).
  const bomb = gzipSync(new Uint8Array(64 * 1024 * 1024));
  let unpacked = 0;
  const counted = new TransformStream<Uint8Array, Uint8Array>({
    transform(part, c) {
      unpacked += part.length;
      c.enqueue(part);
    },
  });
  const gz = await setup(() => new Response(new Blob([bomb]).stream().pipeThrough(new DecompressionStream("gzip")).pipeThrough(counted), { status: 403 }));
  const b = await gz.sender.send((await subscription()).device, { title: "Hi" });
  assert.deepEqual([b.status, b.config, b.dead], [403, true, false]);
  assert.ok(unpacked < 1024 * 1024, `unpacked ${unpacked} bytes of a bomb`);
});
