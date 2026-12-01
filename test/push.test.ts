import { test } from "node:test";
import assert from "node:assert/strict";
import { createPush, type Device, type Message, type Result, type Sender } from "../src/index.ts";
import { MAX_SCOPES } from "../src/push.ts";
import { decrypt, fakeFetch, hexToken, json, p8, serviceAccount, subscription, tick, vapid, type Call } from "./fixtures.ts";

/** Every service configured, against one fake network that `answer` decides. */
async function everything(answer: (call: Call) => Response | Promise<Response>) {
  const key = await p8();
  const sa = await serviceAccount("example-project");
  const web = await vapid();
  const net = fakeFetch((call) => (call.url === "https://oauth2.googleapis.com/token" ? json({ access_token: "ya29.test", expires_in: 3600 }) : answer(call)));
  const push = createPush({
    apns: { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app" },
    fcm: { serviceAccount: sa.account },
    web: { vapid: web.keys },
    fetch: net.fetch,
  });
  return { push, net };
}

const apnsToken = (call: Call) => call.url.split("/").pop();
const fcmToken = (call: Call) => (call.json as { message: { token: string } }).message.token;

test("APNs and FCM together: dead tokens said, the environment learned, headers and data as the apps read them", async () => {
  const good = hexToken("a");
  const sandboxOnly = hexToken("b");
  const gone = hexToken("c");
  const { push, net } = await everything((call) => {
    if (call.url.startsWith("https://fcm.googleapis.com/")) {
      return fcmToken(call) === "fcm-dead"
        ? json({ error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }, 404)
        : json({ name: "projects/example-project/messages/1" });
    }
    const token = apnsToken(call);
    if (token === gone) return json({ reason: "Unregistered", timestamp: 1764400000000 }, 410);
    if (token === sandboxOnly && call.url.includes("api.push.apple.com")) return json({ reason: "BadDeviceToken" }, 400);
    return new Response(null, { status: 200 });
  });
  const devices: Device[] = [
    { platform: "apns", token: good, env: "production" },
    { platform: "apns", token: sandboxOnly, env: null },
    { platform: "apns", token: gone, env: "production" },
    { platform: "fcm", token: "fcm-ok" },
    { platform: "fcm", token: "fcm-dead" },
  ];
  const message: Message = {
    title: "Café ☕",
    body: "José commented: ¡qué bueno! 👍",
    threadId: "p1",
    channelId: "comments",
    data: { type: "comment", post_id: "p1", comment_id: "c1" },
  };
  const results = await push.send(devices, message);

  assert.deepEqual(results.map((r) => r.device), devices, "one result per device, in order");
  assert.deepEqual(results.map((r) => r.ok), [true, true, false, true, false]);
  assert.deepEqual(results.filter((r) => r.dead).map((r) => (r.device as { token: string }).token), [gone, "fcm-dead"]);
  assert.deepEqual(results.map((r) => r.env), [undefined, "sandbox", undefined, undefined, undefined]);
  assert.equal(results[2]!.invalidSince, 1764400000000);

  const apns = net.calls.find((c) => c.url === `https://api.push.apple.com/3/device/${good}`)!;
  assert.equal(apns.headers["apns-topic"], "com.example.app");
  assert.equal(apns.headers["apns-push-type"], "alert");
  assert.match(apns.headers.authorization!, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(apns.json, {
    aps: { alert: { title: "Café ☕", body: "José commented: ¡qué bueno! 👍" }, sound: "default", "thread-id": "p1" },
    type: "comment",
    post_id: "p1",
    comment_id: "c1",
  });

  const fcm = net.calls.find((c) => c.url === "https://fcm.googleapis.com/v1/projects/example-project/messages:send" && fcmToken(c) === "fcm-ok")!;
  assert.equal(fcm.headers.authorization, "Bearer ya29.test");
  const m = (fcm.json as { message: { notification: unknown; data: unknown; android: { notification: { channel_id: string } } } }).message;
  assert.deepEqual(m.notification, { title: "Café ☕", body: "José commented: ¡qué bueno! 👍" });
  assert.deepEqual(m.data, { type: "comment", post_id: "p1", comment_id: "c1" });
  assert.equal(m.android.notification.channel_id, "comments");
  assert.equal("tag" in m.android.notification, false, "thread-id is not FCM's tag");
});

test("web: aes128gcm with VAPID to each browser, and the gone one said dead", async () => {
  const on = await subscription("https://updates.push.services.mozilla.com/wpush/v2/on");
  const goneSub = await subscription("https://web.push.apple.com/gone");
  const { push, net } = await everything((call) => new Response(null, { status: call.url.endsWith("/gone") ? 410 : 201 }));
  const results = await push.send([on.device, goneSub.device], { title: "Café ☕", body: "José commented: ¡qué bueno! 👍", data: { type: "comment", post_id: "p1" } });
  assert.deepEqual(net.calls.map((c) => c.url).sort(), ["https://updates.push.services.mozilla.com/wpush/v2/on", "https://web.push.apple.com/gone"]);
  const call = net.calls.find((c) => c.url.endsWith("/on"))!;
  assert.equal(call.headers["content-encoding"], "aes128gcm");
  assert.ok(call.headers.authorization!.startsWith("vapid t="));
  assert.equal((call.body as Uint8Array)[20], 65, "the aes128gcm header carries the sender key");
  const read = await decrypt(call.body as Uint8Array, on.uaPublic, on.uaPrivate, on.auth);
  assert.deepEqual(JSON.parse(read.text), { title: "Café ☕", body: "José commented: ¡qué bueno! 👍", data: { type: "comment", post_id: "p1" } });
  assert.deepEqual(results.map((r) => [r.ok, r.dead]), [[true, false], [false, true]]);
});

test("a platform that isn't configured is skipped and said, not dropped in silence; nothing configured is not an error", async () => {
  const net = fakeFetch(() => new Response(null, { status: 201 }));
  const web = await vapid();
  const push = createPush({ web: { vapid: web.keys }, fetch: net.fetch });
  assert.deepEqual(push.platforms, ["web"]);
  const sub = await subscription();
  const results = await push.send([{ platform: "apns", token: hexToken("a") }, { platform: "fcm", token: "t" }, sub.device], { title: "Hi" });
  assert.deepEqual(results.map((r) => [r.ok, r.skipped ?? false, r.status, r.reason ?? null]), [
    [false, true, -1, "not-configured"],
    [false, true, -1, "not-configured"],
    [true, false, 201, null],
  ]);
  assert.ok(results.slice(0, 2).every((r) => !r.dead && !r.retryable && !r.config));

  const none = createPush({});
  assert.deepEqual(none.platforms, []);
  assert.deepEqual((await none.send({ platform: "fcm", token: "t" }, { title: "x" }))[0]!.reason, "not-configured");
  assert.deepEqual(await none.send([], { title: "x" }), []);
  const junk = await none.send({ platform: "expo", token: "ExponentPushToken[x]" } as unknown as Device, { title: "x" });
  assert.equal(junk[0]!.reason, "unknown-platform");
});

test("silent goes to phones and is skipped for browsers", async () => {
  const sub = await subscription();
  const { push, net } = await everything(() => new Response(null, { status: 200 }));
  const results = await push.send([{ platform: "apns", token: hexToken("a"), env: "production" }, { platform: "fcm", token: "t" }, sub.device], { silent: true, data: { type: "sync" } });
  assert.deepEqual(results.map((r) => [r.ok, r.skipped ?? false, r.reason ?? null]), [[true, false, null], [true, false, null], [false, true, "silent-not-supported"]]);
  assert.equal(net.calls.filter((c) => c.url.startsWith(sub.device.endpoint)).length, 0);
});

test("devices go through a pool: never more than `concurrency` at once, and every one gets its result", async () => {
  const net = fakeFetch(async () => {
    await tick(5);
    return json({ name: "n" });
  });
  const sa = await serviceAccount();
  const fcmNet = fakeFetch((call) => (call.url.includes("oauth2") ? json({ access_token: "a", expires_in: 3600 }) : net.fetch(call.url, { method: "POST", body: call.body as string })));
  const push = createPush({ fcm: { serviceAccount: sa.account }, fetch: fcmNet.fetch, concurrency: 4 });
  const devices = Array.from({ length: 25 }, (_, i) => ({ platform: "fcm" as const, token: `t${i}` }));
  const results = await push.send(devices, { title: "Hi" });
  assert.equal(results.length, 25);
  assert.ok(results.every((r) => r.ok));
  assert.equal(net.max(), 4);

  const wide = createPush({ fcm: { serviceAccount: sa.account }, fetch: fcmNet.fetch });
  const before = net.calls.length;
  await wide.send(Array.from({ length: 50 }, (_, i) => ({ platform: "fcm" as const, token: `w${i}` })), { title: "Hi" });
  assert.equal(net.calls.length - before, 50);
  assert.ok(net.max() <= 20, "20 at a time unless given");
});

test("it never fails as a whole: a sender that throws gives that device a result, the others go on", async () => {
  const exploding: Sender = {
    platform: "fcm",
    send: async (device) => {
      if ((device as { token: string }).token === "boom") throw new Error("socket hang up");
      return { device, ok: true, status: 200, dead: false, retryable: false, config: false };
    },
  };
  const push = createPush({ fcm: exploding });
  const results = await push.send([{ platform: "fcm", token: "boom" }, { platform: "fcm", token: "fine" }], { title: "x" });
  assert.deepEqual(results.map((r) => [r.ok, r.retryable, r.status]), [[false, true, 0], [true, false, 200]]);
  assert.match(results[0]!.reason!, /socket hang up/);
});

test("a single device is a list of one", async () => {
  const { push } = await everything(() => new Response(null, { status: 200 }));
  const results = await push.send({ platform: "apns", token: hexToken("a"), env: "sandbox" }, { title: "Hi" });
  assert.equal(results.length, 1);
  assert.equal(results[0]!.ok, true);
});

// MARK: The breaker

/** A sender that answers each device as told, to drive the breaker. */
function scripted(platform: "apns" | "fcm" | "web", verdict: (device: Device) => Partial<Result>): Sender {
  return {
    platform,
    send: async (device) => ({ device, ok: false, status: 200, dead: false, retryable: false, config: false, ...verdict(device) }),
  };
}
const notForTopic = { status: 400, reason: "DeviceTokenNotForTopic", dead: true };
const delivered = { ok: true, status: 200 };
const apnsDevices = (n: number) => Array.from({ length: n }, (_, i) => ({ platform: "apns" as const, token: `tok-${i}` }));
const index = (d: Device) => Number((d as { token: string }).token.slice(4));

test("a wrong topic never wipes every token: three or more DeviceTokenNotForTopic that are half the APNs results are our side", async () => {
  const push = createPush({ apns: scripted("apns", (d) => (index(d) < 3 ? notForTopic : delivered)) });
  const results = await push.send(apnsDevices(4), { title: "x" });
  assert.deepEqual(results.map((r) => [r.dead, r.config]), [[false, true], [false, true], [false, true], [false, false]]);
  assert.equal(results[0]!.reason, "DeviceTokenNotForTopic");
});

test("one other app's token among many is still dead: the breaker needs three, and half", async () => {
  const one = createPush({ apns: scripted("apns", (d) => (index(d) === 0 ? notForTopic : delivered)) });
  const r1 = await one.send(apnsDevices(10), { title: "x" });
  assert.deepEqual(r1.filter((r) => r.dead).length, 1);

  // Three of seven: under half.
  const few = createPush({ apns: scripted("apns", (d) => (index(d) < 3 ? notForTopic : delivered)) });
  const r2 = await few.send(apnsDevices(7), { title: "x" });
  assert.deepEqual(r2.filter((r) => r.dead).length, 3);
  assert.ok(r2.every((r) => !r.config));

  // Two of three: under three, and the third took it.
  const two = createPush({ apns: scripted("apns", (d) => (index(d) < 2 ? notForTopic : delivered)) });
  const r3 = await two.send(apnsDevices(3), { title: "x" });
  assert.deepEqual(r3.map((r) => r.dead), [true, true, false]);
});

test("a wrong setting deletes nothing, however few the devices or fresh the process: such an answer is our side until a push went through", async () => {
  // A first setup with one or two test phones, a cold function that sends user by user: nothing has gone through.
  const wrong = createPush({ apns: scripted("apns", () => notForTopic) });
  for (const n of [1, 2, 1]) {
    const results = await wrong.send(apnsDevices(n), { title: "x" });
    assert.ok(results.every((r) => !r.dead && r.config && !r.retryable && r.reason === "DeviceTokenNotForTopic"));
  }
  const fcmWrong = createPush({ fcm: scripted("fcm", () => ({ status: 403, reason: "SENDER_ID_MISMATCH", dead: true })) });
  assert.deepEqual((await fcmWrong.send({ platform: "fcm", token: "t" }, { title: "x" })).map((r) => [r.dead, r.config]), [[false, true]]);

  // Once the topic has taken a push, a stray token's answer is believed, a device at a time.
  let topicWorks = false;
  const later = createPush({ apns: scripted("apns", (d) => (topicWorks && index(d) === 0 ? delivered : notForTopic)) });
  assert.equal((await later.send(apnsDevices(1), { title: "x" }))[0]!.config, true);
  topicWorks = true;
  assert.deepEqual((await later.send(apnsDevices(1), { title: "x" }))[0]!.ok, true);
  topicWorks = false;
  assert.deepEqual((await later.send(apnsDevices(1), { title: "x" })).map((r) => [r.dead, r.config]), [[true, false]]);
});

test("the breaker remembers the last ten minutes, so a server sending a user at a time is held back after two", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  let works = true;
  const push = createPush({ apns: scripted("apns", () => (works ? delivered : notForTopic)) });
  const one = async () => (await push.send(apnsDevices(1), { title: "x" }))[0]!;
  assert.equal((await one()).ok, true, "the topic worked");
  works = false;
  assert.deepEqual([(await one()).dead, (await one()).dead], [true, true]);
  const third = await one();
  assert.deepEqual([third.dead, third.config], [false, true]);
  assert.equal((await one()).config, true);

  // Ten minutes later the window is clear again; what the topic proved still holds.
  t.mock.timers.tick(11 * 60 * 1000);
  assert.equal((await one()).dead, true);
});

test("on the web each push service counts on its own: Chrome's answers never vouch for Safari's", async () => {
  const chrome = await Promise.all(Array.from({ length: 10 }, (_, i) => subscription(`https://fcm.googleapis.com/fcm/send/${i}`)));
  const safari = await Promise.all(Array.from({ length: 2 }, (_, i) => subscription(`https://web.push.apple.com/${i}`)));
  const otherKey = { status: 403, reason: '{"reason":"VapidPkHashMismatch"}', dead: true };
  const push = createPush({ web: scripted("web", (d) => (d.platform === "web" && d.endpoint.startsWith("https://web.push.apple.com") ? otherKey : delivered)) });
  const results = await push.send([...chrome, ...safari].map((s) => s.device), { title: "x" });
  assert.ok(results.slice(0, 10).every((r) => r.ok));
  assert.ok(results.slice(10).every((r) => !r.dead && r.config), "Safari has taken nothing with this key: our side");
});

test("the proof names the configuration: a server keeps it for the next process, and a changed topic or key starts with none", async () => {
  const key = await p8();
  const apnsOptions = { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app" };
  let answer: Response | (() => Response) = () => new Response(null, { status: 200 });
  const net = fakeFetch(() => (typeof answer === "function" ? answer() : answer));
  const device: Device = { platform: "apns", token: hexToken("a"), env: "production" };

  const first = createPush({ apns: apnsOptions, fetch: net.fetch });
  assert.ok((await first.send(device, { title: "x" }))[0]!.ok);
  const kept = first.proof!.seen();
  assert.equal(kept.size, 1);
  const [scope] = [...kept.keys()];
  assert.doesNotMatch(scope!, /com\.example|TEAM/, "a hash, not the topic itself");

  answer = () => json({ reason: "DeviceTokenNotForTopic" }, 400);
  const next = createPush({ apns: apnsOptions, fetch: net.fetch });
  for (const [s, at] of kept) next.proof!.learn(s, at);
  assert.deepEqual((await next.send(device, { title: "x" })).map((r) => [r.dead, r.config]), [[true, false]], "the same topic: a stray token");

  const moved = createPush({ apns: { ...apnsOptions, topic: "com.example.renamed" }, fetch: net.fetch });
  for (const [s, at] of kept) moved.proof!.learn(s, at);
  assert.deepEqual((await moved.send(device, { title: "x" })).map((r) => [r.dead, r.config]), [[false, true]], "another topic: proven by nothing");

  // A sender of an app's own has no id: what it proves lasts as long as its createPush, and isn't kept.
  const custom = createPush({ apns: scripted("apns", () => delivered) });
  await custom.send(apnsDevices(1), { title: "x" });
  assert.equal(custom.proof!.seen().size, 0);
});

test("the breaker holds so many scopes and no more, however many hosts devices name: the most recent stay", async () => {
  // A sender with an id, as the real ones have: its proofs are the kind a server keeps.
  const web: Sender = { ...scripted("web", () => delivered), id: "key-1" };
  const push = createPush({ web });
  const subs = Array.from({ length: MAX_SCOPES * 3 }, (_, i) => ({ platform: "web" as const, endpoint: `https://a${i}.push.example/x`, p256dh: "p", auth: "a" }));
  for (const d of subs) await push.send(d, { title: "x" });
  const seen = push.proof!.seen();
  assert.equal(seen.size, MAX_SCOPES);
  assert.ok([...seen.keys()].some((s) => s.startsWith(`web https://a${subs.length - 1}.push.example `)), "the newest is kept");
  assert.ok(![...seen.keys()].some((s) => s.startsWith("web https://a0.push.example ")), "the oldest is let go");

  // Learnt from elsewhere, the same.
  const fresh = createPush({ web });
  for (let i = 0; i < MAX_SCOPES * 2; i += 1) fresh.proof!.learn(`web https://b${i}.push.example key-1`, 1000 + i);
  assert.equal(fresh.proof!.seen().size, MAX_SCOPES);
});

test("the same breaker for FCM's SENDER_ID_MISMATCH and the web's 403, each platform on its own", async () => {
  const fcmPush = createPush({
    fcm: scripted("fcm", () => ({ status: 403, reason: "SENDER_ID_MISMATCH: SenderId mismatch", dead: true })),
    apns: scripted("apns", () => delivered),
  });
  const fcmDevices = Array.from({ length: 3 }, (_, i) => ({ platform: "fcm" as const, token: `t${i}` }));
  const r = await fcmPush.send([...fcmDevices, ...apnsDevices(5)], { title: "x" });
  assert.deepEqual(r.slice(0, 3).map((x) => [x.dead, x.config]), [[false, true], [false, true], [false, true]]);
  assert.ok(r.slice(3).every((x) => x.ok), "APNs is its own window");

  const subs = await Promise.all([1, 2, 3].map((i) => subscription(`https://push.example/${i}`)));
  const webPushes = createPush({ web: scripted("web", () => ({ status: 403, reason: "forbidden", dead: true })) });
  const w = await webPushes.send(subs.map((s) => s.device), { title: "x" });
  assert.ok(w.every((x) => !x.dead && x.config));

  // A dead answer of another kind is never held back: 410s are certain.
  const gone = createPush({ web: scripted("web", () => ({ status: 410, reason: "gone", dead: true })) });
  assert.ok((await gone.send(subs.map((s) => s.device), { title: "x" })).every((x) => x.dead));
});

test("the fetch given to createPush reaches every sender; one given to a sender wins", async () => {
  const key = await p8();
  const shared = fakeFetch(() => new Response(null, { status: 200 }));
  const own = fakeFetch(() => new Response(null, { status: 200 }));
  const web = await vapid();
  const push = createPush({
    apns: { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app", fetch: own.fetch },
    web: { vapid: web.keys },
    fetch: shared.fetch,
  });
  const sub = await subscription();
  await push.send([{ platform: "apns", token: hexToken("a"), env: "production" }, sub.device], { title: "x" });
  assert.deepEqual(own.calls.map((c) => new URL(c.url).host), ["api.push.apple.com"]);
  assert.deepEqual(shared.calls.map((c) => new URL(c.url).host), ["updates.push.services.mozilla.com"]);
});
