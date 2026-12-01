import { test } from "node:test";
import assert from "node:assert/strict";
import { createPushServer, outsideQuotes, withTables, type PushServerOptions, type Sql } from "../src/server.ts";
import { numbered } from "../src/postgres.ts";
import { openSqlite } from "../src/sqlite.ts";
import { d1Sql } from "../src/d1.ts";
import { pushWorker } from "../src/worker.ts";
import { apnsToken, at, each, fakeD1, fakePush, webDevice, type Backend } from "./backends.ts";

const ADMIN = "admin-token-0123456789";
const CRON = "cron-secret-0123456789";

/** A server whose callers say who they are in `x-user` (a stand-in for verifying a session JWT). */
function api(sql: Backend, o: Partial<PushServerOptions> = {}) {
  const { push, sent } = fakePush();
  const server = createPushServer({
    sql,
    push,
    adminToken: ADMIN,
    cronSecret: CRON,
    authorize: (req) => req.headers.get("x-user"),
    ...o,
  });
  const call = async (method: string, path: string, init: { user?: string; bearer?: string; body?: unknown; type?: string } = {}) => {
    const headers: Record<string, string> = {};
    if (init.user) headers["x-user"] = init.user;
    if (init.bearer) headers.authorization = `Bearer ${init.bearer}`;
    if (init.body !== undefined) headers["content-type"] = init.type ?? "application/json";
    const res = await server.fetch(
      new Request(`http://push.test${path}`, {
        method,
        headers,
        body: init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body),
      }),
    );
    assert.match(res.headers.get("content-type") ?? "application/json", /application\/json/, `${method} ${path} answers JSON`);
    return { status: res.status, body: res.status === 204 ? null : ((await res.json()) as any), headers: res.headers };
  };
  return { server, sent, call };
}

const phone = apnsToken("e");

each("the device routes: the caller's own devices, behind authorize", async (open) => {
  const { call, sent } = api(await open());
  assert.equal((await call("POST", "/push/devices", { body: { platform: "apns", token: phone } })).status, 401);
  assert.equal((await call("POST", "/push/devices", { user: "u1", body: "platform=apns", type: "application/x-www-form-urlencoded" })).status, 415, "only JSON: a form is what another site can post");
  assert.equal((await call("POST", "/push/devices", { user: "u1", body: "{nope", type: "application/json" })).status, 400);
  const bad = await call("POST", "/push/devices", { user: "u1", body: { platform: "apns", token: "zz" } });
  assert.deepEqual([bad.status, bad.body.error], [400, "an APNs token is the device token in hex"]);
  const elsewhere = await call("POST", "/push/devices", { user: "u1", body: webDevice("https://attacker.example/x") });
  assert.deepEqual([elsewhere.status, elsewhere.body.error], [400, "a web device's endpoint is the https address of a browser's push service"], "a host anyone can run is never sent to");

  const made = await call("POST", "/push/devices", { user: "u1", body: { platform: "apns", token: phone, env: null, locale: "es-UY" } });
  assert.equal(made.status, 200);
  assert.deepEqual([made.body.device.platform, made.body.device.token, made.body.device.locale, made.body.device.enabled], ["apns", phone, "es-UY", true]);
  await call("POST", "/push/devices", { user: "u1", body: webDevice() });
  await call("POST", "/push/devices", { user: "u2", body: { platform: "fcm", token: "fcm-token-u2" } });

  const mine = await call("GET", "/push/devices", { user: "u1" });
  assert.deepEqual(mine.body.devices.map((d: any) => d.platform).sort(), ["apns", "web"]);
  assert.ok(mine.body.devices.every((d: any) => !("p256dh" in d) && !("auth" in d)), "the browser's keys stay on the server");

  const test1 = await call("POST", "/push/devices/test", { user: "u1", body: { token: phone } });
  assert.equal(test1.status, 200);
  assert.equal(test1.body.ok, true);
  assert.equal(test1.body.result.status, 200);
  assert.equal(sent.length, 1, "only the device asked for");
  assert.equal(sent[0]!.message.title, "Test notification");
  const worded = await call("POST", "/push/devices/test", { user: "u1", body: { token: phone, title: "Hola", body: "Prueba" } });
  assert.equal(worded.status, 200);
  assert.deepEqual([sent[1]!.message.title, sent[1]!.message.body], ["Hola", "Prueba"]);
  assert.equal((await call("POST", "/push/devices/test", { user: "u1", body: { token: "fcm-token-u2" } })).status, 404, "another user's device is no device of yours");

  await call("POST", "/push/devices", { user: "u1", body: { platform: "apns", token: phone, enabled: false } });
  assert.equal((await call("POST", "/push/devices/test", { user: "u1", body: { token: phone } })).status, 409);
  await call("POST", "/push/devices", { user: "u1", body: { platform: "apns", token: phone } });
  assert.equal((await call("GET", "/push/devices", { user: "u1" })).body.devices.find((d: any) => d.platform === "apns").enabled, false, "launching again keeps it off");

  assert.deepEqual((await call("DELETE", "/push/devices", { user: "u1", body: { token: "fcm-token-u2" } })).body, { ok: true, removed: false });
  assert.deepEqual((await call("DELETE", "/push/devices", { user: "u1", body: { token: phone } })).body, { ok: true, removed: true });
  assert.equal((await call("GET", "/push/devices", { user: "u2" })).body.devices.length, 1);
});

each("withdrawing for the permission spares a device the person switched off; a sign-out forgets it either way", async (open) => {
  const { call } = api(await open());
  const fcm = { platform: "fcm", token: "fcm-token-1" };
  await call("POST", "/push/devices", { user: "u1", body: { ...fcm, enabled: false } });
  // Notifications turned off in the system's settings: the client withdraws, only if the device is on.
  assert.deepEqual((await call("DELETE", "/push/devices", { user: "u1", body: { token: fcm.token, onlyEnabled: true } })).body, { ok: true, removed: false });
  // And back on: registered again, still off, as the person left it.
  assert.equal((await call("POST", "/push/devices", { user: "u1", body: fcm })).body.device.enabled, false);

  await call("POST", "/push/devices", { user: "u1", body: { ...fcm, enabled: true } });
  assert.deepEqual((await call("DELETE", "/push/devices", { user: "u1", body: { token: fcm.token, onlyEnabled: true } })).body, { ok: true, removed: true });
  await call("POST", "/push/devices", { user: "u1", body: { ...fcm, enabled: false } });
  assert.deepEqual((await call("DELETE", "/push/devices", { user: "u1", body: { token: fcm.token } })).body, { ok: true, removed: true }, "a sign-out");
});

each("a test push to a browser says what kind of failure, never what the other end said or why it couldn't be reached", async (open) => {
  const sql = await open();
  const answers: Partial<import("../src/index.ts").Result>[] = [
    { status: 500, reason: "internal-admin-secret-body" },
    { status: 0, reason: "network: fetch failed (ERR_TLS_CERT_ALTNAME_INVALID)", retryable: true },
    { status: 0, reason: "timeout: The operation was aborted due to timeout", retryable: true },
    { status: 302, reason: "Redirect: a push service never redirects" },
    { status: 413, reason: "internal-413-body" },
    { status: 413, reason: "PayloadTooLarge" },
  ];
  let i = 0;
  const server = createPushServer({
    sql,
    push: fakePush(() => ({ ...answers[i++]!, id: "https://inside.example/m/1" })).push,
    authorize: () => "u1",
  });
  const web = webDevice("https://fcm.googleapis.com/fcm/send/x");
  await server.register("u1", web);
  await server.register("u1", { platform: "apns", token: phone });
  const test = async (token: string) => {
    const res = await server.fetch(new Request("http://push.test/push/devices/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) }));
    return ((await res.json()) as { result: { reason?: string; id?: string } }).result;
  };
  const endpoint = (web as { endpoint: string }).endpoint;
  assert.deepEqual(await test(endpoint), { ok: false, status: 500, reason: "HTTP 500", dead: false, retryable: false, config: false });
  assert.equal((await test(endpoint)).reason, "network");
  assert.equal((await test(endpoint)).reason, "timeout");
  assert.equal((await test(endpoint)).reason, "Redirect: a push service never redirects", "the server's own words");
  assert.equal((await test(endpoint)).reason, "HTTP 413", "a 413 of the other end's is its kind only");
  assert.equal((await test(endpoint)).reason, "PayloadTooLarge", "the size the server refused itself");
  i = 0;
  assert.equal((await test(phone)).reason, "internal-admin-secret-body", "APNs' hosts are fixed: its answers are said as they are");
});

each("the clock and the queue: cron secret or admin token, compared in constant time", async (open) => {
  const { call, sent, server } = api(await open());
  await server.register("u1", { platform: "fcm", token: "fcm-token-1" });
  assert.equal((await call("POST", "/push/tick")).status, 401);
  assert.equal((await call("POST", "/push/tick", { bearer: CRON.slice(0, -1) })).status, 401);
  assert.equal((await call("POST", "/push/tick", { bearer: `${CRON}x` })).status, 401);
  assert.equal((await call("POST", "/push/messages", { bearer: CRON, body: { userId: "u1" } })).status, 401, "the cron secret only ticks");

  const queued = await call("POST", "/push/messages", {
    bearer: ADMIN,
    body: [{ userId: "u1", message: { title: "a" } }, { userId: "u1", message: { title: "b" }, sendAfter: new Date(Date.now() + 3_600_000).toISOString() }],
  });
  assert.deepEqual(queued.body, { ok: true, queued: 2 });
  assert.deepEqual((await call("POST", "/push/messages", { bearer: ADMIN, body: { messages: [{ userId: "u1", dedupeKey: "d", message: { title: "c" } }] } })).body, { ok: true, queued: 1 });
  assert.equal((await call("POST", "/push/messages", { bearer: ADMIN, body: { message: { title: "nobody's" } } })).status, 400);
  assert.equal((await call("POST", "/push/messages", { bearer: ADMIN, body: [{ userId: "u1", sendAfter: "someday" }] })).status, 400);

  await new Promise((r) => setTimeout(r, 5));
  const ticked = await call("POST", "/push/tick", { bearer: CRON });
  assert.equal(ticked.status, 200);
  assert.deepEqual([ticked.body.ok, ticked.body.claimed, ticked.body.sent], [true, 2, 2]);
  assert.deepEqual(sent.map((s) => s.message.title).sort(), ["a", "c"]);
  // Vercel Cron calls with GET and its CRON_SECRET as the bearer.
  assert.equal((await call("GET", "/push/tick", { bearer: ADMIN })).status, 200);
});

each("everything else: 404s and 405s as JSON, preflights answered, routes off without what they need", async (open) => {
  const sql = await open();
  const { call } = api(sql);
  assert.equal((await call("GET", "/push/nope")).status, 404);
  assert.deepEqual((await call("GET", "/elsewhere")).body, { error: "not found" });
  assert.equal((await call("PUT", "/push/devices", { user: "u1", body: {} })).status, 405);
  assert.equal((await call("GET", "/push/messages", { bearer: ADMIN })).status, 405);
  const pre = await call("OPTIONS", "/push/devices");
  assert.equal(pre.status, 204);
  assert.match(pre.headers.get("access-control-allow-headers") ?? "", /Authorization/);

  const throwing = api(sql, { authorize: () => { throw new Error("JWSInvalid"); } });
  assert.equal((await throwing.call("GET", "/push/devices", { user: "u1" })).status, 401, "an authorize that throws is a no");

  const bare = api(sql, { authorize: undefined, adminToken: undefined, cronSecret: undefined, basePath: "/api/push/" });
  assert.equal((await bare.call("POST", "/api/push/devices", { user: "u1", body: { platform: "fcm", token: "fcm-token-1" } })).status, 404, "no authorize, no device routes");
  assert.equal((await bare.call("POST", "/api/push/messages", { bearer: "", body: {} })).status, 401, "no admin token, no queue over HTTP");
  assert.equal((await bare.call("POST", "/api/push/tick")).status, 401);
});

test("an error the server can't answer for is a JSON 500, not a crash", async () => {
  const broken: Sql = {
    dialect: "sqlite",
    all: () => Promise.reject(new Error("disk I/O error")),
    run: () => Promise.reject(new Error("disk I/O error")),
    batch: () => Promise.reject(new Error("disk I/O error")),
  };
  const server = createPushServer({ sql: broken, push: fakePush().push });
  const real = console.error;
  console.error = () => undefined;
  try {
    const res = await server.fetch(new Request("http://push.test/push/devices"));
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "server error" });
  } finally {
    console.error = real;
  }
});

test("observe outlives the answer where the platform lets it (a Worker's waitUntil)", async () => {
  const sql = await openSqlite(":memory:");
  const { push } = fakePush(() => ({ status: 410, reason: "Unregistered", dead: true }));
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const seen: string[] = [];
  const server = createPushServer({
    sql,
    push,
    authorize: () => "u1",
    observe: async (e) => {
      await slow;
      seen.push(e.kind);
    },
  });
  await server.register("u1", { platform: "apns", token: apnsToken("f") });
  const waits: Promise<unknown>[] = [];
  const res = await server.fetch(
    new Request("http://x/push/devices/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: apnsToken("f") }) }),
    (p) => waits.push(p),
  );
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [], "answered before the observer finished");
  release();
  await Promise.all(waits);
  assert.deepEqual(seen, ["removed"]);
  sql.close();
});

test("fetch handed to a server as it is: Bun's and Deno's second argument (their server, the connection's info) is not a wait", async () => {
  const sql = await openSqlite(":memory:");
  const seen: string[] = [];
  const server = createPushServer({ sql, push: fakePush(() => ({ status: 410, reason: "Unregistered", dead: true })).push, authorize: () => "u1", observe: (e) => void seen.push(e.kind) });
  await server.register("u1", { platform: "apns", token: apnsToken("f") });
  const serve = server.fetch as (req: Request, info: unknown) => Promise<Response>;
  const bunServer = { port: 3000, upgrade: () => false, requestIP: () => null };
  const res = await serve(
    new Request("http://x/push/devices/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: apnsToken("f") }) }),
    bunServer,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(seen, ["removed"], "observe was waited for, as with no wait at all");
  assert.equal((await serve(new Request("http://x/push/devices"), { remoteAddr: { hostname: "127.0.0.1" } })).status, 200);
  sql.close();
});

test("Cloudflare Workers: fetch and the Cron Trigger, on D1, with the secrets from env", async () => {
  const d1 = fakeD1();
  const { push, sent } = fakePush();
  const env = { DB: d1, ADMIN_TOKEN: ADMIN, CRON_SECRET: CRON, SESSION_KEY: "k" };
  const worker = pushWorker((e: typeof env) => ({ push, authorize: (req) => (req.headers.get("authorization") === `Bearer ${e.SESSION_KEY}` ? "u1" : null) }));
  const waits: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) };

  const reg = await worker.fetch(
    new Request("https://w.test/push/devices", { method: "POST", headers: { authorization: "Bearer k", "content-type": "application/json" }, body: JSON.stringify({ platform: "fcm", token: "fcm-token-1" }) }),
    env,
    ctx,
  );
  assert.equal(reg.status, 200);
  const q = await worker.fetch(
    new Request("https://w.test/push/messages", { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ userId: "u1", message: { title: "from the queue" } }) }),
    env,
  );
  assert.deepEqual(await q.json(), { ok: true, queued: 1 });
  await new Promise((r) => setTimeout(r, 5));
  worker.scheduled({ scheduledTime: Date.now() }, env, ctx);
  await Promise.all(waits);
  assert.deepEqual(sent.map((s) => s.message.title), ["from the queue"]);
  assert.equal((await worker.fetch(new Request("https://w.test/push/tick", { method: "POST", headers: { authorization: `Bearer ${CRON}` } }), env)).status, 200);

  // With no options at all: the services from the secrets (none here), the admin token from ADMIN_TOKEN.
  const bare = pushWorker();
  const benv = { DB: fakeD1(), ADMIN_TOKEN: ADMIN };
  const queue = (bearer: string) =>
    bare.fetch(new Request("https://w.test/push/messages", { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body: JSON.stringify({ userId: "u1", data: { title: "x" } }) }), benv);
  assert.equal((await queue("wrong")).status, 401);
  assert.deepEqual(await (await queue(ADMIN)).json(), { ok: true, queued: 1 });
  d1.close();
  benv.DB.close();
});

test("D1: lists stay under its hundred values a statement", async () => {
  const d1 = fakeD1();
  const sql = d1Sql(d1);
  const { push, sent } = fakePush();
  const server = createPushServer({ sql, push });
  for (let i = 0; i < 120; i += 1) await server.register(`u${i}`, { platform: "fcm", token: `fcm-token-${i}` });
  assert.equal(await server.enqueue(Array.from({ length: 120 }, (_, i) => ({ userId: `u${i}`, groupKey: "g", message: { title: `${i}` } }))), 120);
  const summary = await server.tick(at(1000));
  assert.deepEqual([summary.claimed, summary.sent], [120, 120]);
  assert.equal(sent.length, 120);
  d1.close();
});

test("a `?` or a `{name}` inside a string, a quoted name or a comment is not rewritten", () => {
  assert.equal(
    numbered(`select '?' as "a?", ? as v, $$ ? $$, $t$ ? $t$ -- ?\n /* ? */ , 'it''s ?', ?`),
    `select '?' as "a?", $1 as v, $$ ? $$, $t$ ? $t$ -- ?\n /* ? */ , 'it''s ?', $2`,
  );
  const seen: string[] = [];
  const sql = withTables(
    { dialect: "sqlite", all: async (s) => (seen.push(s), []), run: async (s) => (seen.push(s), { changes: 0 }), batch: async () => undefined },
    "push_",
  );
  void sql.all(`select * from {outbox} where data = '{outbox}' and "{devices}" = ?`);
  assert.deepEqual(seen, [`select * from push_outbox where data = '{outbox}' and "{devices}" = ?`]);
  assert.equal(outsideQuotes(`a 'b' c`, (s) => s.toUpperCase()), `A 'b' C`);
  assert.equal(outsideQuotes(`a 'unterminated ?`, (s) => s.replace("?", "!")), `a 'unterminated ?`);
});
