import { test } from "node:test";
import assert from "node:assert/strict";
import { apnsRequest, lifetime } from "../src/index.ts";

const TOPIC = "com.example.app";
const NOW = Date.parse("2026-11-30T12:00:00Z");

test("an alert: the copy in aps, sound default, the routing data next to aps, an aps key in the data dropped", () => {
  const r = apnsRequest({ title: "Café ☕", body: "José commented", data: { type: "comment", post_id: "p1", aps: { badge: 99 }, none: null } }, TOPIC, NOW);
  assert.deepEqual(r.payload, { aps: { alert: { title: "Café ☕", body: "José commented" }, sound: "default" }, type: "comment", post_id: "p1" });
  assert.equal(r.body, JSON.stringify(r.payload));
  assert.deepEqual(r.headers, {
    "apns-topic": TOPIC,
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-expiration": String(NOW / 1000 + 86400),
    "content-type": "application/json",
  });
});

test("thread-id groups per conversation, with subtitle, badge, category, a quiet alert and an image", () => {
  const r = apnsRequest({
    title: "Café ☕",
    subtitle: "José",
    body: "x",
    threadId: "p1",
    badge: 0,
    category: "COMMENT",
    sound: null,
    image: "https://example.com/a.png",
    data: { type: "comment" },
  }, TOPIC, NOW);
  assert.deepEqual(r.payload, {
    aps: { alert: { title: "Café ☕", subtitle: "José", body: "x" }, badge: 0, "thread-id": "p1", category: "COMMENT", "mutable-content": 1 },
    type: "comment",
    image: "https://example.com/a.png",
  });
  assert.equal(apnsRequest({ title: "x", sound: "chime.caf" }, TOPIC).payload.aps && (apnsRequest({ title: "x", sound: "chime.caf" }, TOPIC).payload.aps as Record<string, unknown>).sound, "chime.caf");
});

test("the raw APNs overrides are merged last: aps keys deep, headers, the topic and push type", () => {
  const r = apnsRequest({
    title: "T",
    apns: {
      aps: { alert: { "launch-image": "x.png" }, "interruption-level": "time-sensitive" },
      headers: { "APNS-Priority": "5", "apns-id": "abc" },
    },
  }, TOPIC, NOW);
  assert.deepEqual(r.payload.aps, { alert: { title: "T", "launch-image": "x.png" }, sound: "default", "interruption-level": "time-sensitive" });
  assert.equal(r.headers["apns-priority"], "5");
  assert.equal(r.headers["apns-id"], "abc");

  const topics = (["liveactivity", "voip", "complication", "fileprovider", "location", "mdm", "alert", "background"] as const).map(
    (pushType) => apnsRequest({ apns: { pushType } }, TOPIC).headers["apns-topic"],
  );
  assert.deepEqual(topics, [
    `${TOPIC}.push-type.liveactivity`, `${TOPIC}.voip`, `${TOPIC}.complication`, `${TOPIC}.pushkit.fileprovider`,
    `${TOPIC}.location-query`, TOPIC, TOPIC, TOPIC,
  ]);
  assert.equal(apnsRequest({ apns: { pushType: "mdm", topic: "com.apple.mgmt.External.x" } }, TOPIC).headers["apns-topic"], "com.apple.mgmt.External.x");
  // An explicit background push is one even without `silent`: content-available and priority 5.
  const bg = apnsRequest({ title: "ignored", apns: { pushType: "background" } }, TOPIC);
  assert.deepEqual([bg.payload.aps, bg.headers["apns-priority"]], [{ "content-available": 1 }, "5"]);
});

test("lifetime: a day unless given; a Date or milliseconds; one already past is now or never", () => {
  assert.deepEqual(lifetime({}, NOW), { ttl: 86400, until: NOW / 1000 + 86400 });
  assert.deepEqual(lifetime({ expiresAt: new Date(NOW + 3600_000) }, NOW), { ttl: 3600, until: NOW / 1000 + 3600 });
  assert.deepEqual(lifetime({ expiresAt: NOW + 60_000 }, NOW), { ttl: 60, until: NOW / 1000 + 60 });
  assert.deepEqual(lifetime({ expiresAt: NOW - 1 }, NOW), { ttl: 0, until: 0 });
});

test("apns.payload is the body as it is: a Wallet pass update is {} to the pass type id", () => {
  const r = apnsRequest({ title: "ignored", data: { a: "1" }, apns: { topic: "pass.com.example.card", payload: {} } }, TOPIC, NOW);
  assert.equal(r.body, "{}");
  assert.equal(r.topic, "pass.com.example.card");
  assert.equal(r.headers["apns-topic"], "pass.com.example.card");
});
