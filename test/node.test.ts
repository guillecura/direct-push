import { test } from "node:test";
import assert from "node:assert/strict";
import * as http2 from "node:http2";
import { connect, type AddressInfo } from "node:net";
import * as root from "../src/index.ts";
import * as node from "../src/node.ts";
import { apnsConnections } from "../src/runtime/connections.ts";
import { decodeJwt, fakeFetch, hexToken, json, p8, serviceAccount } from "./fixtures.ts";

test("direct-push/node is the root, plus http2Fetch and apnsFetch, with its own apns() and createPush()", () => {
  for (const name of Object.keys(root)) assert.ok(name in node, `${name} is exported from direct-push/node too`);
  for (const name of Object.keys(root).filter((n) => n !== "apns" && n !== "createPush")) {
    assert.equal((node as Record<string, unknown>)[name], (root as Record<string, unknown>)[name], name);
  }
  assert.notEqual(node.apns, root.apns);
  assert.notEqual(node.createPush, root.createPush);
  assert.equal(typeof node.http2Fetch, "function");
  assert.equal(typeof node.apnsFetch, "function");
  assert.equal(typeof node.apnsFetch.close, "function");
  assert.equal(node.apnsFetch.sessions, 0, "nothing is opened on import");
});

test("a fetch given still wins: the sender's own, then createPush's, for APNs as for the rest", async () => {
  const key = await p8();
  const sa = await serviceAccount();
  const apnsOptions = { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app" };
  const device = { platform: "apns" as const, token: hexToken("a"), env: "production" as const };

  const own = fakeFetch(() => new Response(null, { status: 200 }));
  assert.equal((await node.apns({ ...apnsOptions, fetch: own.fetch }).send(device, { title: "Hi" })).ok, true);
  assert.equal(own.calls.length, 1);

  const shared = fakeFetch((call) =>
    call.url.includes("oauth2") ? json({ access_token: "ya29.test", expires_in: 3600 }) : call.url.includes("fcm") ? json({ name: "m/1" }) : new Response(null, { status: 200 }),
  );
  const push = node.createPush({ apns: apnsOptions, fcm: { serviceAccount: sa.account }, fetch: shared.fetch });
  const results = await push.send([device, { platform: "fcm", token: "f" }], { title: "Hi" });
  assert.deepEqual(results.map((r) => r.ok), [true, true]);
  assert.deepEqual(shared.calls.map((c) => new URL(c.url).host), ["api.push.apple.com", "oauth2.googleapis.com", "fcm.googleapis.com"]);
  assert.equal(node.apnsFetch.sessions, 0, "the HTTP/2 fetch was never used");
});

test("a fetch that speaks HTTP/1.1 to APNs (Node's, Bun's, a Worker's) is our setup: config, said how to fix it", async () => {
  const key = await p8();
  // What each runtime's global fetch throws when APNs answers in HTTP/2 (seen for real: see test/net.test.ts).
  const throws = [
    new TypeError("fetch failed", { cause: Object.assign(new Error("Response does not match the HTTP/1.1 protocol (Expected HTTP/, RTSP/ or ICE/)"), { name: "HTTPParserError" }) }),
    new Error('Malformed_HTTP_Response fetching "https://api.push.apple.com/3/device/00".'),
    new Error("Server returned invalid HTTP response: The headers sent by the server are not valid. (client error (SendRequest): invalid HTTP version parsed)"),
  ];
  for (const error of throws) {
    const sender = root.apns({ keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app", fetch: fakeFetch(() => { throw error; }).fetch });
    const r = await sender.send({ platform: "apns", token: hexToken("a"), env: "production" }, { title: "Hi" });
    assert.deepEqual([r.ok, r.config, r.retryable, r.dead, r.status], [false, true, false, false, 0], error.message);
    assert.match(r.reason!, /HTTP\/2 only.*direct-push\/node/);
  }

  // The network failing is still the network.
  const sender = root.apns({ keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app", fetch: fakeFetch(() => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" }) }); }).fetch });
  const r = await sender.send({ platform: "apns", token: hexToken("a"), env: "production" }, { title: "Hi" });
  assert.deepEqual([r.config, r.retryable], [false, true]);
});

test("APNs on Node: one connection and one provider token per key, never two teams' tokens on one connection", async (t) => {
  // A fake APNs (h2c): which provider tokens each connection carried.
  const tokens = new Map<http2.Http2Session, string[]>();
  const srv = http2.createServer();
  srv.on("stream", (stream, headers) => {
    const session = stream.session!;
    tokens.set(session, [...(tokens.get(session) ?? []), String(headers.authorization).replace(/^bearer /, "")]);
    stream.respond({ ":status": 200 });
    stream.end();
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of tokens.keys()) s.destroy();
    srv.close();
  });
  const port = (srv.address() as AddressInfo).port;
  // Every connection to api.push.apple.com lands on the fake.
  const connections = apnsConnections(() => node.http2Fetch({ connectOptions: { createConnection: () => connect(port, "127.0.0.1") } }));
  t.after(() => connections.fetch.close());

  const key = await p8();
  const other = await p8();
  const teamA = { keyId: "KEYAAAAAAA", teamId: "TEAMAAAAAA", privateKey: key.pem, topic: "com.example.app" };
  const teamB = { keyId: "KEYBBBBBBB", teamId: "TEAMBBBBBB", privateKey: other.pem, topic: "com.example.other" };
  const device = { platform: "apns" as const, token: hexToken("a"), env: "production" as const };

  // Two apps of two teams in one process, and a handler that builds its sender on every request.
  assert.ok((await connections.apns(teamA).send(device, { title: "a" })).ok);
  assert.ok((await connections.apns(teamB).send(device, { title: "b" })).ok);
  for (let i = 0; i < 3; i += 1) assert.ok((await connections.apns({ ...teamA }).send(device, { title: `again ${i}` })).ok);
  assert.ok((await connections.createPush({ apns: teamA }).send(device, { title: "push" }))[0]!.ok);
  assert.ok((await connections.apns({ ...teamB, fetch: connections.fetch }).send(device, { title: "b, wired by hand" })).ok);

  const byConnection = [...tokens.values()].map((list) => ({
    teams: [...new Set(list.map((jwt) => decodeJwt(jwt).claims.iss))],
    tokens: new Set(list).size,
    pushes: list.length,
  }));
  assert.deepEqual(byConnection, [
    { teams: ["TEAMAAAAAA"], tokens: 1, pushes: 5 },
    { teams: ["TEAMBBBBBB"], tokens: 1, pushes: 2 },
  ], "a connection per key, one token on each however many senders");
  assert.equal(connections.fetch.sessions, 2);
  await connections.fetch.close();
  assert.equal(connections.fetch.sessions, 0);

  // A fetch of the caller's own still wins.
  const own = fakeFetch(() => new Response(null, { status: 200 }));
  assert.ok((await connections.apns({ ...teamA, fetch: own.fetch }).send(device, { title: "own" })).ok);
  assert.equal(own.calls.length, 1);
});
