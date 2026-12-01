// deno test --no-lock --allow-env --allow-net test/deno/   (npm run test:deno)
//
// The root entry as Supabase Edge Functions run it: Deno, its WebCrypto and its fetch. The same cases as the Node
// tests where Deno could differ (the crypto, the Response it builds), and, with DIRECT_PUSH_NET=1, one real request
// to APNs' sandbox through Deno's own fetch, which negotiates HTTP/2.
import assert from "node:assert/strict";
import { apns, createPush, webPush } from "../../src/index.ts";
import { b64url, fromB64url, utf8 } from "../../src/senders/base64.ts";
import { encrypt } from "../../src/senders/webpush.ts";
import { decodeJwt, decrypt, fakeFetch, hexToken, json, p8, subscription, vapid } from "../fixtures.ts";

Deno.test("encrypt matches the RFC 8291 example byte for byte on Deno's WebCrypto", async () => {
  const body = await encrypt(
    { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" },
    utf8("When I grow up, I want to be a watermelon"),
    {
      salt: fromB64url("DGv6ra1nlYgDCS1FRnbzlw"),
      senderPrivate: fromB64url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
      senderPublic: fromB64url("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"),
    },
  );
  assert.equal(b64url(body.slice(86)), "8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ");
});

Deno.test("APNs: the provider token verifies, an unknown environment is learned, a dead token is said", async () => {
  const key = await p8();
  const net = fakeFetch((call) => {
    if (call.url.endsWith(hexToken("c"))) return json({ reason: "Unregistered", timestamp: 1 }, 410);
    if (call.url.endsWith(hexToken("b")) && call.url.includes("api.push.apple.com")) return json({ reason: "BadDeviceToken" }, 400);
    return new Response(null, { status: 200 });
  });
  const sender = apns({ keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app", fetch: net.fetch });
  const learned = await sender.send({ platform: "apns", token: hexToken("b") }, { title: "Hi" });
  assert.deepEqual([learned.ok, learned.env], [true, "sandbox"]);
  const gone = await sender.send({ platform: "apns", token: hexToken("c"), env: "production" }, { title: "Hi" });
  assert.deepEqual([gone.dead, gone.invalidSince], [true, 1]);
  const jwt = decodeJwt(net.calls[0]!.headers.authorization!.slice(7));
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key.publicKey, jwt.signature as BufferSource, jwt.input as BufferSource));
});

Deno.test("Web Push through createPush: the browser reads what was sent", async () => {
  const sub = await subscription();
  const keys = await vapid();
  const net = fakeFetch(() => new Response(null, { status: 201 }));
  const push = createPush({ web: webPush({ vapid: keys.keys, fetch: net.fetch }) });
  const [r] = await push.send(sub.device, { title: "Hi", data: { type: "test" } });
  assert.equal(r!.ok, true);
  const read = await decrypt(net.calls[0]!.body as Uint8Array, sub.uaPublic, sub.uaPrivate, sub.auth);
  assert.deepEqual(JSON.parse(read.text), { title: "Hi", data: { type: "test" } });
});

Deno.test({
  name: "Deno's own fetch reaches APNs over HTTP/2: no provider token is a 403 MissingProviderToken, in APNs' JSON",
  ignore: Deno.env.get("DIRECT_PUSH_NET") !== "1",
  fn: async () => {
    const res = await fetch("https://api.sandbox.push.apple.com/3/device/00", { method: "POST", body: "{}" });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { reason: string }).reason, "MissingProviderToken");
  },
});
