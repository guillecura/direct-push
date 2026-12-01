// deno test --no-lock --allow-env --allow-net test/deno/   (npm run test:deno)
//
// The rest of what a Supabase Edge Function does with the package, on Deno: FCM's token exchange signed with
// Deno's WebCrypto, the services read from `Deno.env`, all three senders with no permissions at all (an Edge
// Function grants few), and the built package, as `npm:direct-push` serves it, doing the same.
import assert from "node:assert/strict";
import * as src from "../../src/index.ts";
import { decodeJwt, decrypt, fakeFetch, hexToken, json, p8, serviceAccount, subscription } from "../fixtures.ts";

/** One fake network for the three services: Google's token exchange, FCM, APNs and a push service. */
function services() {
  return fakeFetch((call) => {
    const url = new URL(call.url);
    if (url.host === "oauth2.googleapis.com") return json({ access_token: "ya29.deno", expires_in: 3600 });
    if (url.host === "fcm.googleapis.com") {
      const token = (call.json as { message: { token: string } }).message.token;
      return token === "gone"
        ? json({ error: { status: "NOT_FOUND", message: "Requested entity was not found.", details: [{ errorCode: "UNREGISTERED" }] } }, 404)
        : json({ name: "projects/app-test/messages/1" });
    }
    if (url.host === "updates.push.services.mozilla.com") return new Response(null, { status: 201 });
    return new Response(null, { status: 200, headers: { "apns-id": "deno-apns-id" } });
  });
}

/** Everything a test needs to send to every platform, made before any permission is taken away. */
async function everything(lib: typeof src) {
  const key = await p8();
  const sa = await serviceAccount();
  const vapid = await lib.generateVapidKeys();
  const sub = await subscription();
  const devices: src.Device[] = [
    { platform: "apns", token: hexToken("a"), env: "production" },
    { platform: "fcm", token: "fcm-ok" },
    { platform: "fcm", token: "gone" },
    sub.device,
  ];
  const options = {
    apns: { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app" },
    fcm: { serviceAccount: sa.account },
    web: { vapid: { ...vapid, subject: "mailto:team@example.com" } },
  };
  return { key, sa, sub, devices, options };
}

const message: src.Message = { title: "Hola", body: "Deno", data: { type: "test", id: 7, nested: { a: 1 } } };

Deno.test("FCM on Deno: the assertion verifies with the key, data goes as strings, UNREGISTERED is dead", async () => {
  const { sa, options } = await everything(src);
  const net = services();
  const push = src.createPush({ fcm: options.fcm, fetch: net.fetch });
  const [sent, gone] = await push.send([{ platform: "fcm", token: "fcm-ok" }, { platform: "fcm", token: "gone" }], message);
  assert.deepEqual([sent!.ok, sent!.id], [true, "projects/app-test/messages/1"]);
  assert.deepEqual([gone!.ok, gone!.dead, gone!.reason], [false, true, "UNREGISTERED: Requested entity was not found."]);

  const exchange = net.calls.filter((c) => c.url === "https://oauth2.googleapis.com/token");
  assert.equal(exchange.length, 1, "one token for both sends");
  const assertion = new URLSearchParams(exchange[0]!.body as string).get("assertion")!;
  const jwt = decodeJwt(assertion);
  assert.equal(jwt.claims.scope, "https://www.googleapis.com/auth/firebase.messaging");
  assert.ok(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", sa.publicKey, jwt.signature as BufferSource, jwt.input as BufferSource));

  const fcmCall = net.calls.find((c) => c.url.includes("fcm.googleapis.com"))!;
  assert.equal(fcmCall.url, "https://fcm.googleapis.com/v1/projects/app-test/messages:send");
  assert.deepEqual((fcmCall.json as { message: { data: unknown } }).message.data, { type: "test", id: "7", nested: '{"a":1}' });
});

Deno.test("pushFromEnv reads Deno.env as an Edge Function's secrets", async () => {
  const { options } = await everything(src);
  const secrets: Record<string, string> = {
    APNS_KEY_ID: options.apns.keyId,
    APNS_TEAM_ID: options.apns.teamId,
    APNS_PRIVATE_KEY: options.apns.privateKey.replace(/\n/g, "\\n"),
    APNS_BUNDLE_ID: options.apns.topic,
    FCM_SERVICE_ACCOUNT: JSON.stringify(options.fcm.serviceAccount),
    VAPID_PUBLIC_KEY: options.web.vapid.publicKey,
    VAPID_PRIVATE_KEY: options.web.vapid.privateKey,
    VAPID_SUBJECT: options.web.vapid.subject,
  };
  for (const [k, v] of Object.entries(secrets)) Deno.env.set(k, v);
  try {
    const o = src.pushFromEnv((name) => Deno.env.get(name));
    assert.equal(o.apns?.topic, "com.example.app");
    const push = src.createPush({ ...o, fetch: services().fetch });
    assert.deepEqual(push.platforms, ["apns", "fcm", "web"]);
    const [r] = await push.send({ platform: "apns", token: hexToken("a"), env: "production" }, message);
    assert.equal(r!.ok, true, r!.reason);
  } finally {
    for (const k of Object.keys(secrets)) Deno.env.delete(k);
  }
});

// What an Edge Function may not do (read files, the environment, the network beyond the fetch it is handed) the
// senders never need: keys come in as strings, the network is the fetch.
const ready = await everything(src);
Deno.test({
  name: "all three senders with no permissions at all",
  permissions: "none",
  fn: async () => {
    const net = services();
    const push = src.createPush({ ...ready.options, fetch: net.fetch });
    const results = await push.send(ready.devices, message);
    assert.deepEqual(results.map((r) => [r.ok, r.dead]), [[true, false], [true, false], [false, true], [true, false]]);
    const web = net.calls.find((c) => c.url.startsWith("https://updates.push.services.mozilla.com/"))!;
    const read = await decrypt(web.body as Uint8Array, ready.sub.uaPublic, ready.sub.uaPrivate, ready.sub.auth);
    assert.deepEqual(JSON.parse(read.text), { title: "Hola", body: "Deno", data: message.data });
  },
});

Deno.test({
  name: "apns() from the root on Deno's own fetch gets APNs' answer: a throwaway key is InvalidProviderToken, our side",
  ignore: Deno.env.get("DIRECT_PUSH_NET") !== "1",
  fn: async () => {
    const sender = src.apns({ keyId: "ABCDE12345", teamId: "FGHIJ67890", privateKey: ready.options.apns.privateKey, topic: "com.example.app" });
    const r = await sender.send({ platform: "apns", token: "00".repeat(32), env: "sandbox" }, message);
    assert.deepEqual([r.status, r.reason, r.config, r.dead], [403, "InvalidProviderToken", true, false]);
  },
});

// The built package, as `npm:direct-push` (or esm.sh) hands it to Deno. `npm run build` makes it; without it this
// test says so and is skipped.
const dist = (await import("../../dist/index.js").catch(() => null)) as typeof src | null;
Deno.test({
  name: `the built package (dist/index.js) sends on Deno${dist ? "" : ": skipped, run npm run build first"}`,
  ignore: dist === null,
  fn: async () => {
    const lib = dist!;
    const { devices, options, sub } = await everything(lib);
    const net = services();
    const push = lib.createPush({ ...options, fetch: net.fetch });
    const results = await push.send(devices, message);
    assert.deepEqual(results.map((r) => r.ok), [true, true, false, true]);
    assert.equal(results[2]!.dead, true);
    const web = net.calls.find((c) => c.url.startsWith("https://updates.push.services.mozilla.com/"))!;
    assert.equal(JSON.parse((await decrypt(web.body as Uint8Array, sub.uaPublic, sub.uaPrivate, sub.auth)).text).title, "Hola");
    assert.equal(lib.isApnsToken(hexToken("a")), true);
  },
});
