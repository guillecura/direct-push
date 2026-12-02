import { test } from "node:test";
import assert from "node:assert/strict";
import { PUSH_SERVICES, createPush, type Device, type Message, type Result, type Sender } from "../src/index.ts";
import type { Push } from "../src/push.ts";
import { createPushServer, DeviceError, MIGRATIONS, migrate, withTables, type Group, type PushEvent, type PushServerOptions } from "../src/server.ts";
import { outcome } from "../src/server/flush.ts";
import { openSqlite } from "../src/sqlite.ts";
import { numbered, pgSql } from "../src/postgres.ts";
import { MIN, PGlite, apnsToken, at, each, fakePostgresJs, fakePush, tokenOf, webDevice, type Backend } from "./backends.ts";
import { postgresJsSql } from "../src/postgres.ts";
import { fakeFetch, json, p8, subscription, tick, vapid } from "./fixtures.ts";

/** A server on `sql` with fake senders, and what it told `observe`. */
function serve(sql: Backend, answer?: Parameters<typeof fakePush>[0], o: Partial<PushServerOptions> = {}) {
  const { push, sent } = fakePush(answer);
  const events: PushEvent[] = [];
  const server = createPushServer({ sql, push, observe: (e) => void events.push(e), ...o });
  return { server, sent, events };
}

interface Row {
  id: string;
  user_id: string;
  attempts: number;
  sent_at: number | null;
  claimed_at: number | null;
  send_after: number;
  last_error: string | null;
  data: string | null;
  message: string | null;
}

async function outbox(sql: Backend): Promise<Row[]> {
  const rows = await sql.all<Record<string, unknown>>(`select * from push_outbox order by created_at, id`);
  const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
  return rows.map((r) => ({ ...r, attempts: Number(r.attempts), sent_at: n(r.sent_at), claimed_at: n(r.claimed_at), send_after: Number(r.send_after) }) as Row);
}

const iphone = apnsToken("a");

each("a device is one row per token: the same user keeps its switch, another takes it over switched on", async (open) => {
  const sql = await open();
  const { server } = serve(sql);
  const first = await server.register("u1", { platform: "apns", token: iphone.toUpperCase(), env: "development" } as unknown as Device, { locale: "es-UY" });
  assert.equal(first.token, iphone, "an APNs token is kept in lower case");
  assert.equal(first.env, "sandbox", "Apple's `development` is the sandbox");
  assert.equal(first.locale, "es-UY");
  assert.equal(first.enabled, true);

  await server.register("u1", { platform: "apns", token: iphone }, { enabled: false });
  const again = await server.register("u1", { platform: "apns", token: iphone, env: null }, { locale: null });
  assert.equal(again.enabled, false, "registering again on launch never turns a device back on");
  assert.equal(again.env, "sandbox", "an unknown environment keeps the one known");
  assert.equal(again.locale, "es-UY", "no locale keeps the one known");
  assert.equal(again.id, first.id);
  assert.ok(again.updatedAt >= first.updatedAt);

  const moved = await server.register("u2", { platform: "apns", token: iphone }, { locale: "pt" });
  assert.equal(moved.userId, "u2");
  assert.equal(moved.enabled, true, "a token new to this user starts on");
  assert.equal(moved.env, "sandbox", "the environment is the token's, whoever has it");
  assert.deepEqual(await server.devices("u1"), []);
  assert.deepEqual((await server.devices("u2")).map((d) => d.token), [iphone]);

  await server.register("u2", { platform: "fcm", token: "fcm-token-1" });
  await server.register("u2", webDevice());
  assert.deepEqual((await server.devices("u2")).map((d) => d.platform).sort(), ["apns", "fcm", "web"]);
  assert.equal(await server.unregister("fcm-token-1", "u1"), false, "only the owner's");
  assert.equal(await server.unregister("fcm-token-1", "u2"), true);
  assert.equal(await server.unregister(iphone.toUpperCase()), true, "by token, in whatever case");
  assert.deepEqual((await server.devices("u2")).map((d) => d.platform), ["web"]);

  const bad: unknown[] = [
    { platform: "apns", token: "not-hex" },
    { platform: "apns", token: iphone, env: "staging" },
    { platform: "fcm", token: "short" },
    { platform: "expo", token: "ExponentPushToken[x]" },
    { ...webDevice("http://push.example.com/x") },
    { ...webDevice("https://10.0.0.1/x") },
    { ...webDevice("https://localhost/x") },
    { ...webDevice("https://localhost./x") },
    { ...webDevice("https://push.example.com./x") },
    { ...webDevice("https://push.example.com:8443/x") },
    // A host anyone can run, however much it looks like a push service's.
    { ...webDevice("https://push.example.com/x") },
    { ...webDevice("https://fcm.googleapis.com.attacker.example/x") },
    { ...webDevice("https://notify.windows.com/w/?token=x") },
    { ...webDevice(), p256dh: "AAAA" },
    { ...webDevice(), auth: "" },
  ];
  for (const device of bad) {
    await assert.rejects(server.register("u1", device as Device), DeviceError, JSON.stringify(device));
  }
  // A browser's own `subscription.toJSON()` will do.
  const w = webDevice("https://updates.push.services.mozilla.com/wpush/v2/x") as Device & { platform: "web" };
  const json = { endpoint: w.endpoint, keys: { p256dh: w.p256dh, auth: w.auth } };
  assert.equal((await server.register("u3", json as unknown as Device)).platform, "web");
});

each("a queued push goes to every device of its user once, and the row says so", async (open) => {
  const sql = await open();
  const { server, sent, events } = serve(sql);
  const web = webDevice();
  await server.register("u1", { platform: "apns", token: iphone });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.register("u1", web);
  await server.register("u2", { platform: "fcm", token: "fcm-token-2" });

  const expiresAt = new Date(Date.now() + 3 * 60 * MIN);
  assert.equal(await server.enqueue({ userId: "u1", type: "hello", message: { title: "Hi", body: "There", data: { id: 7 }, expiresAt } }), 1);
  const summary = await server.tick(at(1000));
  assert.deepEqual(summary, { claimed: 1, sent: 1, retried: 0, failed: 0, expired: 0, deferred: 0, devicesRemoved: 0 });
  assert.deepEqual(sent.map((s) => tokenOf(s.device)).sort(), [iphone, "fcm-token-1", tokenOf(web)].sort());
  assert.ok(sent.every((s) => s.message === sent[0]!.message), "one message for all three");
  assert.equal(sent[0]!.message.title, "Hi");
  assert.deepEqual(sent[0]!.message.data, { id: 7 });
  assert.equal(sent[0]!.message.expiresAt, expiresAt.getTime(), "a Date in a queued message comes back as the same instant");

  const [row] = await outbox(sql);
  assert.ok(row!.sent_at);
  assert.equal(row!.last_error, null);
  assert.equal(row!.attempts, 1);
  assert.equal((await server.tick(at(2000))).claimed, 0, "a row is sent once");
  assert.deepEqual(events.filter((e) => e.kind === "tick").length, 2);
});

each("without a debounce a tick right after a burst sends all of it", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql);
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue(Array.from({ length: 20 }, (_, i) => ({ userId: "u1", message: { title: `${i}` } })));
  assert.equal((await server.tick()).sent, 20);
  assert.equal(sent.length, 20);
});

each("a dedupe key queues once, and values are bound: JSON with quotes, `?` and `{outbox}` goes in and out as it was", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql);
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  const tricky = { title: "It's '?' {outbox} $1 -- not a comment", body: "/* ? */ $$ ? $$", data: { q: "a?b", "{devices}": "'; drop table push_devices; --" } };
  const items = [
    { userId: "u1", dedupeKey: "reminder:1", message: tricky },
    { userId: "u1", dedupeKey: "reminder:1", message: { title: "twice in one call" } },
  ];
  assert.equal(await server.enqueue(items), 1);
  assert.equal(await server.enqueue({ userId: "u1", dedupeKey: "reminder:1", message: { title: "again later" } }), 0);
  // 30 at once: more values than D1 takes in one statement, so they go in several.
  assert.equal(await server.enqueue(Array.from({ length: 30 }, (_, i) => ({ userId: "u9", data: { title: `n${i}` } }))), 30);
  await server.tick(at(1000));
  const mine = sent.find((s) => tokenOf(s.device) === "fcm-token-1");
  assert.deepEqual({ ...mine!.message, expiresAt: undefined }, { ...tricky, expiresAt: undefined });
  assert.equal((await sql.all(`select * from push_devices`)).length, 1, "nothing was run from the data");
});

each("rows of one group go as one push, rendered once per language of the user's devices", async (open) => {
  const sql = await open();
  const groups: Group[] = [];
  const render = (g: Group): Message => {
    groups.push(g);
    const n = g.rows.length;
    return { title: g.locale === "es" ? `${n} comentarios` : `${n} comments`, data: { type: g.type, ids: g.rows.map((r) => r.data?.id) } };
  };
  const { server, sent } = serve(sql, undefined, { render });
  await server.register("u1", { platform: "apns", token: iphone }, { locale: "en" });
  await server.register("u1", { platform: "fcm", token: "fcm-token-es" }, { locale: "es" });
  await server.register("u2", { platform: "fcm", token: "fcm-token-u2" });
  for (const id of [1, 2, 3]) await server.enqueue({ userId: "u1", type: "comment", groupKey: "post:9", data: { id } });
  await server.enqueue({ userId: "u1", type: "like", data: { id: 4 } });
  await server.enqueue({ userId: "u2", type: "comment", groupKey: "post:9", data: { id: 5 } });

  const summary = await server.tick(at(1000));
  assert.equal(summary.claimed, 5);
  assert.equal(summary.sent, 5);
  const comments = groups.filter((g) => g.userId === "u1" && g.groupKey === "post:9");
  assert.deepEqual(comments.map((g) => [g.locale, g.rows.map((r) => r.data?.id)]).sort(), [["en", [1, 2, 3]], ["es", [1, 2, 3]]]);
  assert.equal(groups.filter((g) => g.userId === "u2").length, 1, "the same key of another user is another group");
  const toU1 = sent.filter((s) => s.message.data?.type === "comment" && tokenOf(s.device) !== "fcm-token-u2");
  assert.deepEqual(toU1.map((s) => [tokenOf(s.device), s.message.title]).sort(), [[iphone, "3 comments"], ["fcm-token-es", "3 comentarios"]]);
  assert.equal(sent.length, 5, "the burst once per device, the like once per device, u2's once");
});

each("the default render: a row's own message, else its data's title and body with the rest as data", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql);
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", type: "invite", data: { title: "Ana invited you", body: "Lunch on Friday", post: "p1" } });
  await server.enqueue({ userId: "u1", data: { nothing: "to show" } });
  const summary = await server.tick(at(1000));
  assert.equal(summary.sent, 2);
  assert.deepEqual(sent.map((s) => [s.message.title, s.message.body, s.message.data]), [["Ana invited you", "Lunch on Friday", { type: "invite", post: "p1" }]]);
  const rows = await outbox(sql);
  assert.deepEqual(rows.map((r) => r.last_error).sort(), [null, "nothing-to-send"].sort());
});

each("debounce: a group still getting rows waits, but never longer than maxDebounceMs after its first", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql, undefined, { debounceMs: MIN, maxDebounceMs: 10 * MIN });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", groupKey: "g", message: { title: "1" } });
  await server.enqueue({ userId: "u1", groupKey: "g", message: { title: "2" } });
  assert.equal((await server.tick(at(30_000))).claimed, 0, "still a burst");
  assert.equal((await server.tick(at(61_000))).claimed, 2);
  assert.deepEqual(sent.map((s) => s.message.title), ["2"], "one push, the newest's words");

  // A group that never goes quiet: its first row is eleven minutes old, its newest just in.
  await server.enqueue({ userId: "u1", groupKey: "h", message: { title: "old" } });
  await sql.run(`update push_outbox set created_at = ? where group_key = ?`, [Date.now() - 11 * MIN, "h"]);
  await server.enqueue({ userId: "u1", groupKey: "h", message: { title: "new" } });
  assert.equal((await server.tick(at(1000))).claimed, 2, "past maxDebounceMs it goes");
});

each("a tick takes whole groups: the batch never cuts one in two", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql, undefined, { batch: 2 });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.register("u2", { platform: "fcm", token: "fcm-token-2" });
  for (const i of [0, 1, 2]) await server.enqueue({ userId: "u1", groupKey: "big", message: { title: `big ${i}` } });
  await server.enqueue({ userId: "u2", message: { title: "solo a" } });
  await server.enqueue({ userId: "u2", message: { title: "solo b" } });
  await sql.run(`update push_outbox set created_at = created_at - ? where group_key = ?`, [5 * MIN, "big"]);

  assert.equal((await server.tick(at(1000))).claimed, 3, "the oldest group whole, though larger than the batch");
  assert.equal((await server.tick(at(2000))).claimed, 2);
  assert.deepEqual(sent.map((s) => s.message.title), ["big 2", "solo a", "solo b"]);

  const four = serve(sql, undefined, { batch: 4 }).server;
  for (const i of [0, 1]) await four.enqueue({ userId: "u1", groupKey: "two", message: { title: `two ${i}` } });
  for (const i of [0, 1, 2]) await four.enqueue({ userId: "u2", groupKey: "three", message: { title: `three ${i}` } });
  await sql.run(`update push_outbox set created_at = created_at - ? where group_key = ?`, [5 * MIN, "two"]);
  assert.equal((await four.tick(at(3000))).claimed, 2, "2 + 3 is more than 4: the second group waits whole");
  assert.equal((await four.tick(at(4000))).claimed, 3);
});

each("quietUntil holds a user's rows until then, without counting it as a try", async (open) => {
  const sql = await open();
  const end = Date.now() + 60 * MIN;
  const { server, sent } = serve(sql, undefined, {
    quietUntil: (userId, now) => (userId === "u1" && now.getTime() < end ? new Date(end) : null),
  });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.register("u2", { platform: "fcm", token: "fcm-token-2" });
  await server.enqueue([{ userId: "u1", message: { title: "for u1" } }, { userId: "u2", message: { title: "for u2" } }]);

  const first = await server.tick(at(1000));
  assert.deepEqual([first.claimed, first.sent, first.deferred], [2, 1, 1]);
  const held = (await outbox(sql)).find((r) => r.user_id === "u1")!;
  assert.deepEqual([held.attempts, held.send_after, held.claimed_at, held.sent_at], [0, end, null, null]);
  assert.equal((await server.tick(at(30 * MIN))).claimed, 0);
  assert.equal((await server.tick(new Date(end + 1000))).sent, 1);
  assert.deepEqual(sent.map((s) => s.message.title), ["for u2", "for u1"]);
});

each("answers about devices: gone ones removed (an APNs one only if not registered since), environments learnt", async (open) => {
  const sql = await open();
  const unknownEnv = apnsToken("b");
  const reinstalled = apnsToken("c");
  const goneForGood = apnsToken("d");
  let registeredAt = 0;
  const { server, events } = serve(sql, (device) => {
    switch (tokenOf(device)) {
      case unknownEnv:
        return { ok: true, status: 200, env: "sandbox" };
      case reinstalled:
        return { status: 410, reason: "Unregistered", dead: true, invalidSince: registeredAt - 60_000 };
      case goneForGood:
        return { status: 410, reason: "Unregistered", dead: true, invalidSince: Date.now() + 60_000 };
      case "fcm-token-dead":
        return { status: 404, reason: "UNREGISTERED", dead: true };
      default:
        return { ok: true, status: 200 };
    }
  });
  await server.register("u1", { platform: "apns", token: unknownEnv });
  registeredAt = (await server.register("u1", { platform: "apns", token: reinstalled })).updatedAt;
  await server.register("u1", { platform: "apns", token: goneForGood });
  await server.register("u1", { platform: "fcm", token: "fcm-token-dead" });
  await server.register("u1", { platform: "fcm", token: "fcm-token-ok" });
  await server.enqueue({ userId: "u1", message: { title: "x" } });

  const summary = await server.tick(at(1000));
  assert.equal(summary.devicesRemoved, 2);
  assert.equal(summary.sent, 1);
  const left = await server.devices("u1");
  assert.deepEqual(left.map((d) => d.token).sort(), [unknownEnv, reinstalled, "fcm-token-ok"].sort());
  assert.equal(left.find((d) => d.token === unknownEnv)!.env, "sandbox");
  assert.deepEqual(events.filter((e) => e.kind === "removed").map((e) => (e as { token: string }).token).sort(), [goneForGood, "fcm-token-dead"].sort());

  // Sending now (no outbox) keeps the answers the same way.
  const results = await server.send("u1", { title: "now" });
  assert.equal(results.length, 3);
});

each("every device gone, or none at all: the rows are done, and say why", async (open) => {
  const sql = await open();
  const { server } = serve(sql, () => ({ status: 410, reason: "Unregistered", dead: true }));
  await server.register("u1", { platform: "apns", token: iphone });
  await server.enqueue([{ userId: "u1", message: { title: "a" } }, { userId: "nobody", message: { title: "b" } }]);
  const summary = await server.tick(at(1000));
  assert.deepEqual([summary.sent, summary.devicesRemoved], [2, 1]);
  assert.deepEqual((await outbox(sql)).map((r) => r.last_error).sort(), ["devices-gone", "no-devices"]);
});

each("a failure that can work later goes back in the queue, later each time, until the tries run out", async (open) => {
  const sql = await open();
  let retryAfter: number | undefined;
  const { server, events } = serve(sql, () => ({ status: 503, reason: "ServiceUnavailable", retryable: true, retryAfter }), { maxAttempts: 3 });
  await server.register("u1", { platform: "apns", token: iphone });
  await server.enqueue({ userId: "u1", message: { title: "x" } });

  const t0 = Date.now() + 1000;
  assert.equal((await server.tick(new Date(t0))).retried, 1);
  let [row] = await outbox(sql);
  assert.deepEqual([row!.attempts, row!.send_after - t0, row!.claimed_at, row!.sent_at, row!.last_error], [1, 2 * MIN, null, null, "ServiceUnavailable"]);
  assert.equal((await server.tick(new Date(t0 + MIN))).claimed, 0, "not before its time");

  retryAfter = 15 * 60;
  assert.equal((await server.tick(new Date(t0 + 2 * MIN))).retried, 1);
  [row] = await outbox(sql);
  assert.equal(row!.send_after - (t0 + 2 * MIN), 15 * MIN, "Retry-After, when longer than the backoff");

  const last = await server.tick(new Date(t0 + 17 * MIN));
  assert.deepEqual([last.retried, last.failed], [0, 1]);
  [row] = await outbox(sql);
  assert.deepEqual([row!.attempts, !!row!.sent_at, row!.last_error], [3, true, "ServiceUnavailable"]);
  assert.deepEqual(events.filter((e) => e.kind === "retry" || e.kind === "failed").map((e) => e.kind), ["retry", "retry", "failed"]);
});

each("one device took it while another failed for now: sent, not retried", async (open) => {
  const sql = await open();
  const { server } = serve(sql, (d) => (d.platform === "fcm" ? { status: 500, retryable: true } : { ok: true, status: 200 }));
  await server.register("u1", { platform: "apns", token: iphone });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", message: { title: "x" } });
  assert.equal((await server.tick(at(1000))).sent, 1);
});

each("our side wrong: the rows fail, observe hears of it, and a wrong topic deletes nobody's device", async (open) => {
  const sql = await open();
  // The real createPush, with an APNs sender for the wrong app: every token is DeviceTokenNotForTopic.
  const wrongTopic: Sender = {
    platform: "apns",
    send: async (device) => ({ device, ok: false, status: 400, reason: "DeviceTokenNotForTopic", dead: true, retryable: false, config: false }),
  };
  const events: PushEvent[] = [];
  const server = createPushServer({ sql, push: createPush({ apns: wrongTopic }), observe: (e) => void events.push(e) });
  for (const c of ["1", "2", "3"]) await server.register("u1", { platform: "apns", token: apnsToken(c) });
  await server.register("u1", webDevice());
  await server.enqueue({ userId: "u1", message: { title: "x" } });

  const summary = await server.tick(at(1000));
  assert.deepEqual([summary.failed, summary.devicesRemoved], [1, 0]);
  assert.equal((await server.devices("u1")).length, 4, "the breaker held: no device deleted");
  const config = events.find((e) => e.kind === "config");
  assert.ok(config && config.kind === "config");
  assert.deepEqual(config.results.map((r) => r.reason).sort(), ["DeviceTokenNotForTopic", "DeviceTokenNotForTopic", "DeviceTokenNotForTopic", "not-configured"]);
  assert.equal(config.rows.length, 1);
  assert.equal((await outbox(sql))[0]!.last_error, "DeviceTokenNotForTopic, not-configured", "each reason once");
});

each("rows past their time are dropped as expired, sent or not due", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql);
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", message: { title: "stale" }, expiresAt: Date.now() - 1 });
  await server.enqueue({ userId: "u1", message: { title: "later" }, sendAfter: Date.now() + 2 * MIN, expiresAt: new Date(Date.now() + MIN).toISOString() });
  await server.enqueue({ userId: "u1", message: { title: "fresh" } });
  const summary = await server.tick(at(2 * MIN));
  assert.deepEqual([summary.expired, summary.claimed, summary.sent], [2, 1, 1]);
  assert.deepEqual(sent.map((s) => s.message.title), ["fresh"]);
  assert.deepEqual((await outbox(sql)).map((r) => r.last_error).sort(), [null, "expired", "expired"].sort());
});

each("a tick that died leaves its rows leased: taken again only once the lease is up", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql);
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", message: { title: "x" } });
  const t0 = Date.now() + 1000;
  await sql.run(`update push_outbox set claimed_at = ?, attempts = 1`, [t0]);
  assert.equal((await server.tick(new Date(t0 + 5 * MIN))).claimed, 0, "still another tick's");
  assert.equal((await server.tick(new Date(t0 + 11 * MIN))).sent, 1);
  assert.equal((await outbox(sql))[0]!.attempts, 2);
  assert.equal(sent.length, 1);
});

each("render or quietUntil throwing (what they read is down): the rows wait and try again", async (open) => {
  const sql = await open();
  let down = true;
  const { server, sent } = serve(sql, undefined, {
    render: (g) => {
      if (down) throw new Error("profiles unavailable");
      return { title: `${g.rows.length}` };
    },
  });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", message: { title: "x" } });
  const t0 = Date.now() + 1000;
  assert.equal((await server.tick(new Date(t0))).retried, 1);
  assert.equal((await outbox(sql))[0]!.last_error, "hook: profiles unavailable");
  down = false;
  assert.equal((await server.tick(new Date(t0 + 2 * MIN))).sent, 1);
  assert.equal(sent.length, 1);
});

each("the tables take a prefix and the schema is applied once", async (open) => {
  const sql = await open();
  const server = createPushServer({ sql, push: fakePush().push, tablePrefix: "np_" });
  await server.devices("u1");
  await server.tick();
  const [meta] = await sql.all<{ value: string }>(`select value from np_meta where key = 'schema'`);
  assert.equal(Number(meta!.value), MIGRATIONS.length);
  // A second server (a second cold instance) finds it done.
  await createPushServer({ sql, push: fakePush().push, tablePrefix: "np_" }).devices("u1");
  assert.throws(() => createPushServer({ sql, push: fakePush().push, tablePrefix: "x; drop table y" }));
});

test("sqlite: the tables, with their prefix", async () => {
  const sql = await openSqlite(":memory:");
  await createPushServer({ sql, push: fakePush().push }).tick();
  const tables = (await sql.all<{ name: string }>(`select name from sqlite_master where type = 'table' order by name`)).map((t) => t.name);
  assert.deepEqual(tables, ["push_devices", "push_meta", "push_outbox"]);
  sql.close();
});

test("postgres: row level security is on for every table, with no policy (only the server's connection uses them)", async () => {
  const pg = new PGlite();
  const sql = pgSql(pg);
  await createPushServer({ sql, push: fakePush().push }).tick();
  const rows = await sql.all<{ relname: string; relrowsecurity: boolean }>(
    `select relname, relrowsecurity from pg_class where relkind = 'r' and relname like 'push%' order by relname`,
  );
  assert.deepEqual(rows, [
    { relname: "push_devices", relrowsecurity: true },
    { relname: "push_meta", relrowsecurity: true },
    { relname: "push_outbox", relrowsecurity: true },
  ]);
  assert.deepEqual(await sql.all(`select * from pg_policies where tablename like 'push%'`), []);

  // The table owner bypasses it, which is what the server connects as; a role without that sees nothing.
  await pg.exec(`create role reader; grant select on push_outbox to reader;`);
  await createPushServer({ sql, push: fakePush().push }).enqueue({ userId: "u1", message: { title: "x" } });
  await pg.exec(`set role reader`);
  assert.deepEqual((await pg.query(`select count(*)::int as n from push_outbox`)).rows, [{ n: 0 }]);
  await pg.exec(`reset role`);
  assert.deepEqual((await pg.query(`select count(*)::int as n from push_outbox`)).rows, [{ n: 1 }]);
  await pg.close();
});

test("postgres.js (Supabase's Edge Functions): register, queue, tick and answers on the same store", async () => {
  const pg = new PGlite();
  const sql = postgresJsSql(fakePostgresJs(pg));
  const { push, sent } = fakePush((d) => (tokenOf(d) === "fcm-token-dead" ? { status: 404, dead: true } : { ok: true, status: 200, env: d.platform === "apns" ? "sandbox" : undefined }));
  const server = createPushServer({ sql, push });
  await server.register("u1", { platform: "apns", token: iphone });
  await server.register("u1", { platform: "fcm", token: "fcm-token-dead" }, { locale: "es" });
  assert.equal(await server.enqueue([{ userId: "u1", dedupeKey: "k", message: { title: "x" } }, { userId: "u1", dedupeKey: "k", message: { title: "y" } }]), 1);
  const summary = await server.tick(at(1000));
  assert.deepEqual([summary.claimed, summary.sent, summary.devicesRemoved], [1, 1, 1]);
  assert.equal(sent.length, 2);
  assert.equal((await server.devices("u1"))[0]!.env, "sandbox");
  await pg.close();
});

test("a pool's transaction runs on one connection of its own", async () => {
  const pg = new PGlite();
  const log: string[] = [];
  const pool = {
    totalCount: 1,
    query: (text: string, values?: unknown[]) => {
      log.push(`pool: ${text.split(" ")[0]}`);
      return pg.query(text, values);
    },
    connect: async () => ({
      query: (text: string, values?: unknown[]) => {
        log.push(`client: ${text.split(" ")[0]}`);
        return pg.query(text, values);
      },
      release: () => log.push("released"),
    }),
  };
  const sql = pgSql(pool);
  await sql.batch([[`create table t (x int)`, []], [`insert into t values (?)`, [1]]]);
  assert.deepEqual(log, ["client: begin", "client: create", "client: insert", "client: commit", "released"]);
  assert.deepEqual((await sql.all(`select x from t`)), [{ x: 1 }]);
  await assert.rejects(sql.batch([[`insert into t values (?)`, [2]], [`insert into nope values (1)`, []]]));
  assert.deepEqual(await sql.all(`select x from t order by x`), [{ x: 1 }], "all or none");
  await pg.close();
});

test("the observe hook never holds up or breaks a tick", async () => {
  const sql = await openSqlite(":memory:");
  const { push } = fakePush();
  const server = createPushServer({ sql, push, observe: () => { throw new Error("alerting is down"); } });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", message: { title: "x" } });
  const errors: unknown[] = [];
  const real = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    assert.equal((await server.tick(at(1000))).sent, 1);
  } finally {
    console.error = real;
  }
  assert.ok(errors.length > 0);
  sql.close();
});

test("results keep their device, so the caller can tell which is which", async () => {
  const sql = await openSqlite(":memory:");
  const { push } = fakePush();
  const server = createPushServer({ sql, push });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  const results: Result[] = await server.send("u1", { title: "x" });
  assert.deepEqual(results.map((r) => [r.ok, tokenOf(r.device)]), [[true, "fcm-token-1"]]);
  assert.deepEqual(await server.send("nobody", { title: "x" }), []);
  sql.close();
});

// MARK: What the review found

each("debounce: a row with no group key never waits, while a group beside it still does", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql, undefined, { debounceMs: 2 * MIN });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", message: { title: "Your login code is 123456" } });
  await server.enqueue({ userId: "u1", groupKey: "post:9", message: { title: "a comment" } });
  const first = await server.tick(at(1000));
  assert.equal(first.claimed, 1, "the lone row at once");
  assert.deepEqual(sent.map((s) => s.message.title), ["Your login code is 123456"]);
  assert.equal((await server.tick(at(60_000))).claimed, 0, "the group waits out its burst");
  assert.equal((await server.tick(at(2 * MIN + 1000))).claimed, 1);
});

each("a wrong topic deletes nothing at any pace: one push every quarter of an hour, a fresh process each time", async (open) => {
  const sql = await open();
  const key = await p8();
  const apnsOptions = { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.wrong" };
  const net = fakeFetch(() => json({ reason: "DeviceTokenNotForTopic" }, 400));
  for (const c of ["1", "2", "3", "4", "5", "6"]) await createPushServer({ sql, push: { apns: { ...apnsOptions, fetch: net.fetch } } }).register(`u${c}`, { platform: "apns", token: apnsToken(c) });

  const t0 = Date.now() + 1000;
  for (const [i, user] of ["u1", "u2", "u3", "u4", "u5", "u6"].entries()) {
    const events: PushEvent[] = [];
    // A cold function: a new server, so a new createPush, each time.
    const server = createPushServer({ sql, push: { apns: { ...apnsOptions, fetch: net.fetch } }, observe: (e) => void events.push(e) });
    await server.enqueue({ userId: user, message: { title: "x" } });
    const summary = await server.tick(new Date(t0 + i * 15 * MIN));
    assert.deepEqual([summary.devicesRemoved, summary.failed], [0, 1], user);
    assert.ok(events.some((e) => e.kind === "config"), "someone is told");
  }
  assert.equal((await sql.all(`select * from push_devices`)).length, 6, "every phone kept");
});

each("a stray token is still deleted once the configuration is proven, and the proof outlives the process", async (open) => {
  const sql = await open();
  const key = await p8();
  const apnsOptions = { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app" };
  const stray = apnsToken("f");
  const net = fakeFetch((call) => (call.url.endsWith(stray) ? json({ reason: "DeviceTokenNotForTopic" }, 400) : new Response(null, { status: 200 })));
  const make = (topic = apnsOptions.topic) => createPushServer({ sql, push: { apns: { ...apnsOptions, topic, fetch: net.fetch } } });

  const first = make();
  await first.register("u1", { platform: "apns", token: iphone });
  assert.ok((await first.send("u1", { title: "x" }))[0]!.ok, "the topic takes a push: proven");

  // Another process, on the same tables: its first answer about the stray token is believed.
  const second = make();
  await second.register("u2", { platform: "apns", token: stray });
  const [r] = await second.send("u2", { title: "x" });
  assert.deepEqual([r!.dead, r!.config], [true, false]);
  assert.deepEqual(await second.devices("u2"), []);

  // A process with another topic proves nothing yet: the same answer keeps the device.
  const renamed = make("com.example.renamed");
  await renamed.register("u3", { platform: "apns", token: stray });
  const [w] = await renamed.send("u3", { title: "x" });
  assert.deepEqual([w!.dead, w!.config], [false, true]);
  assert.equal((await renamed.devices("u3")).length, 1);
});

each("our side wrong on one platform, a passing failure on another: the rows wait for the one that can take them", async (open) => {
  const sql = await open();
  const { server, events } = serve(sql, (d) =>
    d.platform === "apns" ? { status: 403, reason: "InvalidProviderToken", config: true } : { status: 503, reason: "UNAVAILABLE", retryable: true, retryAfter: 120 },
  );
  await server.register("u1", { platform: "apns", token: iphone });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue({ userId: "u1", message: { title: "x" } });
  const summary = await server.tick(at(1000));
  assert.deepEqual([summary.retried, summary.failed], [1, 0]);
  assert.ok(events.some((e) => e.kind === "config"), "the alert is raised all the same");
});

test("outcome: a platform left unset or misconfigured never makes another device's passing failure final", () => {
  const device: Device = { platform: "fcm", token: "t" };
  const r = (fields: Partial<Result>): Result => ({ device, ok: false, status: 0, dead: false, retryable: false, config: false, ...fields });
  const busy = r({ status: 503, reason: "UNAVAILABLE", retryable: true, retryAfter: 120 });
  assert.deepEqual(outcome([r({ status: 403, reason: "InvalidProviderToken", config: true }), busy]), { kind: "retry", reason: "InvalidProviderToken, UNAVAILABLE", retryAfter: 120 });
  assert.equal(outcome([r({ status: -1, reason: "not-configured", skipped: true }), busy]).kind, "retry");
  assert.deepEqual(outcome([r({ status: 403, reason: "InvalidProviderToken", config: true })]), { kind: "failed", reason: "InvalidProviderToken", config: true });
  assert.deepEqual(outcome([r({ status: 403, reason: "InvalidProviderToken", config: true }), r({ status: 400, reason: "INVALID_ARGUMENT" })]), { kind: "failed", reason: "InvalidProviderToken", config: true });
  assert.deepEqual(outcome([busy, r({ status: 400, reason: "INVALID_ARGUMENT" })]), { kind: "failed", reason: "INVALID_ARGUMENT", config: false });
});

each("the tick counts every device it removed, however many groups ran at once", async (open) => {
  const sql = await open();
  const { server, events } = serve(sql, () => ({ status: 410, reason: "Unregistered", dead: true }));
  for (let i = 0; i < 8; i += 1) {
    await server.register(`u${i}`, { platform: "apns", token: apnsToken(i.toString(16)) });
    await server.enqueue({ userId: `u${i}`, message: { title: "x" } });
  }
  const summary = await server.tick(at(1000));
  assert.equal(summary.devicesRemoved, 8);
  assert.equal(events.filter((e) => e.kind === "removed").length, 8);
  assert.equal((await sql.all(`select * from push_devices`)).length, 0);
});

each("times are whole milliseconds: a fraction is rounded, a number no date can be is the caller's mistake", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql);
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  const due = Date.now() + 1234.5;
  assert.equal(await server.enqueue({ userId: "u1", message: { title: "x", expiresAt: due + 3_600_000.25 }, sendAfter: due, expiresAt: due + 3_600_000.75 }), 1);
  const [row] = await outbox(sql);
  assert.equal(row!.send_after, Math.round(due));
  await assert.rejects(server.enqueue({ userId: "u1", sendAfter: 1e20 }), /sendAfter is a date/);
  await assert.rejects(server.enqueue({ userId: "u1", message: { expiresAt: 1e300 } }), /message.expiresAt is a date/);
  assert.equal((await server.tick(new Date(due + 1000))).sent, 1);
  assert.equal(sent[0]!.message.expiresAt, Math.round(due + 3_600_000.25));
});

each("platforms: a row for the web reaches the user's browsers only; send renders once per language, for the platforms asked", async (open) => {
  const sql = await open();
  const { server, sent } = serve(sql);
  const web = webDevice();
  await server.register("u1", { platform: "apns", token: iphone }, { locale: "es" });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" }, { locale: "en" });
  await server.register("u1", web, { locale: "en" });

  await server.enqueue({ userId: "u1", platforms: ["web"], message: { title: "Parked for two hours" } });
  await assert.rejects(server.enqueue({ userId: "u1", platforms: ["expo" as never] }), /platforms/);
  await assert.rejects(server.enqueue({ userId: "u1", platforms: [] }), /platforms/);
  await server.tick(at(1000));
  assert.deepEqual(sent.map((s) => tokenOf(s.device)), [tokenOf(web)]);

  sent.length = 0;
  const results = await server.send("u1", (locale) => ({ title: locale === "es" ? "Hola" : "Hello" }));
  assert.deepEqual(results.map((r) => r.ok), [true, true, true]);
  assert.deepEqual(sent.map((s) => [tokenOf(s.device), s.message.title]).sort(), [[iphone, "Hola"], ["fcm-token-1", "Hello"], [tokenOf(web), "Hello"]].sort());

  sent.length = 0;
  await server.send("u1", { title: "browsers only" }, { platforms: ["web"] });
  assert.deepEqual(sent.map((s) => tokenOf(s.device)), [tokenOf(web)]);
  sent.length = 0;
  assert.deepEqual(await server.send("u1", (locale) => (locale === "es" ? null : { title: "en only" })).then((r) => r.length), 2);
});

each("keep: what an app sent through push itself is kept the same way (an APNs token registered again since stays)", async (open) => {
  const sql = await open();
  const { server, events } = serve(sql);
  const again = await server.register("u1", { platform: "apns", token: iphone });
  await server.register("u1", { platform: "fcm", token: "fcm-token-gone" });
  const result = (device: Device, fields: Partial<Result>): Result => ({ device, ok: false, status: 410, dead: true, retryable: false, config: false, ...fields });
  const removed = await server.keep("u1", [
    result({ platform: "apns", token: iphone }, { reason: "Unregistered", invalidSince: again.updatedAt - 1000 }),
    result({ platform: "fcm", token: "fcm-token-gone" }, { status: 404, reason: "UNREGISTERED" }),
  ]);
  assert.equal(removed, 1);
  assert.deepEqual((await server.devices("u1")).map((d) => d.token), [iphone]);
  assert.equal(events.filter((e) => e.kind === "removed").length, 1);
});

each("a migration that adds a column, run by two instances at once, is done once", async (open) => {
  const sql = await open();
  const tables = withTables(sql, "push_");
  await migrate(tables);
  // The second instance read the count before the first wrote it.
  await sql.run(`update push_meta set value = ? where key = 'schema'`, [String(MIGRATIONS.length - 1)]);
  await migrate(tables);
  const [meta] = await sql.all<{ value: string }>(`select value from push_meta where key = 'schema'`);
  assert.equal(Number(meta!.value), MIGRATIONS.length);
});

test("postgres: a tick locks each group it takes as a whole, so a tick beside it can't take part of one", async () => {
  const pg = new PGlite();
  const base = pgSql(pg);
  // The claim, run in a transaction of its own so the locks it took can be read before they go.
  const locks: number[] = [];
  const sql = {
    ...base,
    all: async <T>(text: string, params: readonly unknown[] = []) => {
      if (!text.includes("pg_try_advisory_xact_lock")) return base.all<T>(text, params);
      return pg.transaction(async (tx) => {
        const rows = (await tx.query<T>(numbered(text), [...params])).rows;
        locks.push((await tx.query<{ n: number }>(`select count(*)::int as n from pg_locks where locktype = 'advisory'`)).rows[0]!.n);
        return rows;
      });
    },
  };
  const { push } = fakePush();
  const server = createPushServer({ sql, push });
  for (const u of ["u1", "u2"]) await server.register(u, { platform: "fcm", token: `fcm-token-${u}` });
  for (const i of [0, 1, 2]) await server.enqueue({ userId: "u1", groupKey: "g", message: { title: `${i}` } });
  await server.enqueue([{ userId: "u2", message: { title: "a" } }, { userId: "u2", message: { title: "b" } }]);
  const summary = await server.tick(at(1000));
  assert.equal(summary.claimed, 5);
  assert.deepEqual(locks, [3], "one lock per group: u1's burst, and u2's two lone rows");
  assert.deepEqual((await pg.query(`select count(*)::int as n from pg_locks where locktype = 'advisory'`)).rows, [{ n: 0 }], "gone with the statement");
  await pg.close();
});

// MARK: What the security review found

each("a browser's endpoint is one of the push services': the server's pushServices adds a host, for its sender too", async (open) => {
  const sql = await open();
  for (const endpoint of ["https://web.push.apple.com/x", "https://wns2-par02p.notify.windows.com/w/?token=x", "https://updates.push.services.mozilla.com/wpush/v2/x"]) {
    assert.equal((await serve(sql).server.register("u1", webDevice(endpoint))).platform, "web", endpoint);
  }

  const keys = await vapid();
  const net = fakeFetch(() => new Response(null, { status: 201 }));
  const plain = createPushServer({ sql, push: { web: { vapid: keys.keys, fetch: net.fetch } } });
  const own = await subscription("https://push.example.com/send/1");
  await assert.rejects(plain.register("u2", own.device), DeviceError);

  const server = createPushServer({ sql, push: { web: { vapid: keys.keys, fetch: net.fetch } }, pushServices: [...PUSH_SERVICES, "push.example.com"] });
  await server.register("u2", own.device);
  const [r] = await server.send("u2", { title: "x" });
  assert.equal(r!.ok, true, "the sender the server made takes the same hosts");
  assert.deepEqual(net.calls.map((c) => c.url), [own.device.endpoint]);
});

each("a user keeps so many devices: registering one more forgets the one registered longest ago", async (open) => {
  const sql = await open();
  const { server } = serve(sql);
  await server.register("u2", { platform: "fcm", token: "someone-else" });
  for (let i = 0; i < 25; i += 1) {
    await server.register("u1", { platform: "fcm", token: `fcm-token-${String(i).padStart(2, "0")}` });
    await tick(5);
  }
  const mine = (await server.devices("u1")).map((d) => d.token).sort();
  assert.equal(mine.length, 20);
  assert.deepEqual(mine.slice(0, 2), ["fcm-token-05", "fcm-token-06"], "the five registered first are gone");
  assert.equal((await server.devices("u2")).length, 1, "nobody else's");

  // Registering again (every launch) keeps a device among the most recent.
  await server.register("u1", { platform: "fcm", token: "fcm-token-05" });
  await tick(5);
  await server.register("u1", { platform: "fcm", token: "fcm-token-new" });
  const after = (await server.devices("u1")).map((d) => d.token);
  assert.ok(after.includes("fcm-token-05") && !after.includes("fcm-token-06"));

  const few = serve(sql, undefined, { maxDevices: 2 }).server;
  for (const t of ["a-token-1", "a-token-2", "a-token-3"]) {
    await few.register("u3", { platform: "fcm", token: t });
    // Apart by more than a millisecond: a 1 ms timer can fire within the same one under load, and two at the same
    // time tie for "registered longest ago".
    await tick(5);
  }
  assert.deepEqual((await few.devices("u3")).map((d) => d.token).sort(), ["a-token-2", "a-token-3"]);
});

each("the proof a server keeps is the most recent hundred: a start reads no more, and a new one prunes the rest", async (open) => {
  const sql = await open();
  const key = await p8();
  const net = fakeFetch(() => new Response(null, { status: 200 }));
  const make = () => createPushServer({ sql, push: { apns: { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app", fetch: net.fetch } } });
  await make().devices("nobody");
  // What a table could hold from before: many more proofs than anyone needs.
  const old = Array.from({ length: 300 }, (_, i) => [`insert into push_meta (key, value) values (?, ?)`, [`proof:web https://a${i}.push.example k`, String(1_700_000_000_000 + i)]] as const);
  for (let i = 0; i < old.length; i += 50) await sql.batch(old.slice(i, i + 50));

  const server = make();
  await server.devices("nobody");
  const seen = [...server.push.proof!.seen().keys()];
  assert.equal(seen.length, 100);
  assert.ok(seen.includes("web https://a299.push.example k") && !seen.includes("web https://a199.push.example k"), "the newest");

  await server.register("u1", { platform: "apns", token: iphone, env: "production" });
  assert.equal((await server.send("u1", { title: "x" }))[0]!.ok, true);
  const kept = (await sql.all<{ key: string }>(`select key from push_meta where key like 'proof:%'`)).map((r) => r.key);
  assert.equal(kept.length, 100);
  assert.ok(kept.some((k) => k.startsWith("proof:apns ")), "the new proof is kept");
  assert.ok(kept.includes("proof:web https://a201.push.example k") && !kept.includes("proof:web https://a200.push.example k"), "the oldest went");
});

test("sqlite: a proof in use is written again every hour, so pruning the old ones never drops it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-30T12:00:00Z") });
  const t0 = Date.now();
  const sql = await openSqlite(":memory:");
  const key = await p8();
  const net = fakeFetch(() => new Response(null, { status: 200 }));
  const server = createPushServer({ sql, push: { apns: { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app", fetch: net.fetch } } });
  await server.register("u1", { platform: "apns", token: iphone, env: "production" });
  await server.send("u1", { title: "x" });
  // Proofs written since, by other processes, newer than this one's.
  for (let i = 1; i <= 150; i += 1) await sql.run(`insert into push_meta (key, value) values (?, ?)`, [`proof:web https://a${i}.push.example k`, String(t0 + i)]);
  const apnsProof = async () => (await sql.all<{ value: string }>(`select value from push_meta where key like 'proof:apns %'`)).map((r) => Number(r.value));

  t.mock.timers.tick(30 * MIN);
  await server.send("u1", { title: "x" });
  assert.deepEqual(await apnsProof(), [t0], "not every push");
  t.mock.timers.tick(31 * MIN);
  await server.send("u1", { title: "x" });
  assert.deepEqual(await apnsProof(), [t0 + 61 * MIN], "an hour on, written again");
  assert.equal((await sql.all(`select key from push_meta where key like 'proof:%'`)).length, 100, "and the oldest pruned");
  sql.close();
});

each("a tick out of time puts the groups it hasn't started back, untried, and the next tick sends them", async (open) => {
  const sql = await open();
  const sent: string[] = [];
  // Every push takes a while: a push service that answers slowly.
  const push: Push = {
    platforms: ["fcm"],
    async send(devices, message) {
      await tick(600);
      const list = Array.isArray(devices) ? devices : [devices as Device];
      sent.push(message.title!);
      return list.map((device) => ({ device, ok: true, status: 200, dead: false, retryable: false, config: false }));
    },
  };
  const server = createPushServer({ sql, push, tickBudgetMs: 300 });
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  await server.enqueue(Array.from({ length: 10 }, (_, i) => ({ userId: "u1", message: { title: `${i}` } })));

  const first = await server.tick();
  assert.deepEqual([first.claimed, first.sent, first.deferred], [10, 8, 2], "eight groups at once start; the two after them would start late");
  const back = (await outbox(sql)).filter((r) => r.sent_at === null);
  assert.deepEqual(back.map((r) => [r.attempts, r.claimed_at]), [[0, null], [0, null]], "not a try, and free for the next tick");

  const second = await server.tick();
  assert.deepEqual([second.claimed, second.sent], [2, 2]);
  assert.equal(sent.length, 10);
});

each("a test push is the caller's to see and raises no alert, however often they ask; a queued push still does", async (open) => {
  const sql = await open();
  const { server, events } = serve(sql, () => ({ status: 401, reason: "rotate your key at https://phish.example", config: true }), { authorize: () => "u1" });
  const web = webDevice();
  await server.register("u1", web);
  for (let i = 0; i < 3; i += 1) {
    const res = await server.fetch(new Request("http://push.test/push/devices/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tokenOf(web) }) }));
    const body = (await res.json()) as { ok: boolean; result: { reason: string; config: boolean } };
    assert.deepEqual([body.ok, body.result.reason, body.result.config], [false, "HTTP 401", true]);
  }
  assert.equal(events.filter((e) => e.kind === "config").length, 0);

  await server.enqueue({ userId: "u1", message: { title: "x" } });
  await server.tick(at(1000));
  assert.equal(events.filter((e) => e.kind === "config").length, 1);
});
