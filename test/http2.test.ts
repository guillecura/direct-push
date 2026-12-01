import { test } from "node:test";
import assert from "node:assert/strict";
import * as http2 from "node:http2";
import { connect, createServer as createNetServer, type Socket, type AddressInfo } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APNS_HOSTS, apns, createPush, type Device } from "../src/index.ts";
import { http2Fetch, type Http2Fetch } from "../src/runtime/http2.ts";
import { hexToken, p8, tick } from "./fixtures.ts";

const { NGHTTP2_REFUSED_STREAM, NGHTTP2_CANCEL, NGHTTP2_NO_ERROR } = http2.constants;

type Handler = (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders, n: number) => void;

/** A local HTTP/2 server (h2c, or TLS with `secure`), counting its connections, sessions and streams. */
async function server(handler: Handler, o: { settings?: http2.Settings; secure?: { key: string; cert: string } } = {}) {
  const s = o.secure
    ? http2.createSecureServer({ ...o.secure, settings: o.settings })
    : http2.createServer({ settings: o.settings });
  const sockets: Socket[] = [];
  const sessions: http2.ServerHttp2Session[] = [];
  let streams = 0;
  s.on(o.secure ? "secureConnection" : "connection", (socket: Socket) => sockets.push(socket));
  s.on("session", (session) => sessions.push(session));
  s.on("stream", (stream, headers) => {
    streams += 1;
    // A client that goes away mid-answer is not this server's failure.
    stream.on("error", () => undefined);
    handler(stream, headers, streams);
  });
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address() as AddressInfo;
  return {
    origin: `${o.secure ? "https://localhost" : "http://127.0.0.1"}:${port}`,
    port,
    sockets,
    sessions,
    streams: () => streams,
    close: () =>
      new Promise<void>((resolve) => {
        for (const session of sessions) session.destroy();
        s.close(() => resolve());
      }),
  };
}

/** Reads the whole request body, then answers. */
function reply(stream: http2.ServerHttp2Stream, answer: (body: string) => void) {
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(c));
  stream.on("end", () => answer(Buffer.concat(chunks).toString("utf8")));
}

const ok = (stream: http2.ServerHttp2Stream, text = "ok") => {
  if (!stream.destroyed) stream.respond({ ":status": 200, "content-type": "text/plain" });
  if (!stream.destroyed) stream.end(text);
};

/** A fetch made for one test, closed after it. */
function h2(t: { after(fn: () => unknown): void }, o?: Parameters<typeof http2Fetch>[0]): Http2Fetch {
  const f = http2Fetch(o);
  t.after(() => f.close());
  return f;
}

test("a request goes out as HTTP/2 with its method, path, headers and body; the answer is a Response", async (t) => {
  const srv = await server((stream, headers) =>
    reply(stream, (body) => {
      stream.respond({ ":status": 403, "apns-id": "abc-123", "content-type": "application/json", "set-cookie": ["a=1", "b=2"] });
      stream.end(JSON.stringify({
        reason: "MissingProviderToken",
        method: headers[":method"],
        path: headers[":path"],
        authority: headers[":authority"],
        topic: headers["apns-topic"],
        length: headers["content-length"],
        connection: headers.connection ?? null,
        body,
      }));
    }));
  t.after(srv.close);
  const fetch = h2(t);

  const res = await fetch(`${srv.origin}/3/device/00?x=1`, {
    method: "post",
    // `connection` is HTTP/1.1's and HTTP/2 forbids it: dropped, not an error.
    headers: { "apns-topic": "com.example.app", Connection: "keep-alive" },
    body: '{"aps":{}}',
  });
  assert.equal(res.status, 403);
  assert.equal(res.ok, false);
  assert.equal(res.headers.get("apns-id"), "abc-123");
  assert.equal(res.url, `${srv.origin}/3/device/00?x=1`);
  assert.deepEqual(await res.json(), {
    reason: "MissingProviderToken",
    method: "POST",
    path: "/3/device/00?x=1",
    authority: `127.0.0.1:${srv.port}`,
    topic: "com.example.app",
    length: "10",
    connection: null,
    body: '{"aps":{}}',
  });

  // Bytes, a URL object and a Request work as they do with fetch.
  const bytes = await fetch(new URL(`${srv.origin}/bytes`), { method: "POST", body: new TextEncoder().encode("é") });
  assert.equal(((await bytes.json()) as { body: string }).body, "é");
  const request = await fetch(new Request(`${srv.origin}/req`, { method: "PUT", body: "r", headers: { "apns-topic": "t" } }));
  assert.deepEqual(
    (({ method, path, topic, body }) => ({ method, path, topic, body }))((await request.json()) as Record<string, unknown>),
    { method: "PUT", path: "/req", topic: "t", body: "r" },
  );
});

test("one session per origin, however many requests, at once or one after another", async (t) => {
  const a = await server((stream) => setTimeout(() => ok(stream, "a"), 5));
  const b = await server((stream) => ok(stream, "b"));
  t.after(a.close);
  t.after(b.close);
  const fetch = h2(t);

  const texts = await Promise.all(Array.from({ length: 30 }, () => fetch(`${a.origin}/`).then((r) => r.text())));
  assert.ok(texts.every((x) => x === "a"));
  for (let i = 0; i < 5; i += 1) assert.equal(await (await fetch(`${a.origin}/`)).text(), "a");
  assert.equal(await (await fetch(`${b.origin}/`)).text(), "b");

  assert.equal(a.sessions.length, 1, "35 requests, one connection");
  assert.equal(a.streams(), 35);
  assert.equal(b.sessions.length, 1);
  assert.equal(fetch.sessions, 2);
});

test("a server that takes one stream at a time (as APNs does at first) gets them in turn on the same connection", async (t) => {
  let now = 0;
  let most = 0;
  const srv = await server(
    (stream) => {
      now += 1;
      most = Math.max(most, now);
      setTimeout(() => {
        now -= 1;
        ok(stream);
      }, 5);
    },
    { settings: { maxConcurrentStreams: 1 } },
  );
  t.after(srv.close);
  const fetch = h2(t);
  const statuses = await Promise.all(Array.from({ length: 10 }, () => fetch(`${srv.origin}/`).then((r) => r.status)));
  assert.deepEqual(statuses, Array(10).fill(200));
  assert.equal(most, 1);
  assert.equal(srv.sessions.length, 1);
});

test("GOAWAY: the request in flight finishes, the next one connects again", async (t) => {
  const srv = await server((stream, _headers, n) => {
    if (n === 1) {
      // Lets this stream finish and takes no new ones, as APNs does before it closes a connection.
      stream.session?.goaway(NGHTTP2_NO_ERROR, stream.id);
      setTimeout(() => ok(stream, "first"), 10);
      return;
    }
    ok(stream, `then ${n}`);
  });
  t.after(srv.close);
  const fetch = h2(t);

  assert.equal(await (await fetch(`${srv.origin}/`)).text(), "first");
  await tick(10);
  assert.equal(fetch.sessions, 0, "out of the pool once it said GOAWAY");
  assert.equal(await (await fetch(`${srv.origin}/`)).text(), "then 2");
  assert.equal(srv.sessions.length, 2);
  assert.equal(fetch.sessions, 1);
});

test("a stream the server refused without reading it is sent once more; refused again, it fails like fetch", async (t) => {
  let refuse = 1;
  const srv = await server((stream) => {
    if (refuse > 0) {
      refuse -= 1;
      stream.close(NGHTTP2_REFUSED_STREAM);
      return;
    }
    reply(stream, (body) => ok(stream, `got ${body}`));
  });
  t.after(srv.close);
  const fetch = h2(t);

  const res = await fetch(`${srv.origin}/`, { method: "POST", body: "the same body" });
  assert.equal(await res.text(), "got the same body");
  assert.equal(srv.streams(), 2);

  refuse = 5;
  const error = await fetch(`${srv.origin}/`, { method: "POST", body: "x" }).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof TypeError);
  assert.equal(error.message, "fetch failed");
  assert.match(String((error.cause as Error).message), /NGHTTP2_REFUSED_STREAM|code 7/);
  assert.equal(srv.streams(), 4, "one try and one more, not a loop");
});

test("a burst on a new connection waits for the server's SETTINGS: one that takes one stream refuses none, through a GOAWAY too", async (t) => {
  for (const [n, warm] of [[5, false], [5, true], [10, true]] as const) {
    let first = warm ? 2 : 1;
    const srv = await server(
      (stream, _headers, k) => {
        if (k === first) {
          // APNs ending a connection: this stream finishes, the ones after it go elsewhere.
          stream.session?.goaway(NGHTTP2_NO_ERROR, stream.id);
          setTimeout(() => ok(stream, "first"), 10);
          return;
        }
        setTimeout(() => ok(stream, `then ${k}`), 5);
      },
      { settings: { maxConcurrentStreams: 1 } },
    );
    const fetch = http2Fetch();
    if (warm) await (await fetch(`${srv.origin}/`, { method: "POST", body: "w" })).text();
    const answers = await Promise.all(
      Array.from({ length: n }, () => fetch(`${srv.origin}/`, { method: "POST", body: "x" }).then((r) => r.status, (e: Error) => `${e.message}: ${(e.cause as Error)?.message}`)),
    );
    await fetch.close();
    await srv.close();
    assert.deepEqual(answers, Array(n).fill(200), `${n} at once, ${warm ? "warm" : "cold"}`);
    first = 0;
  }
});

test("a GOAWAY with an error: a request the server may have read fails instead of going twice; one past its last stream goes again", async (t) => {
  const seen: string[] = [];
  let sawSecond!: () => void;
  const second = new Promise<void>((resolve) => (sawSecond = resolve));
  let secondId = 0;
  const srv = await server((stream, headers) => {
    const path = String(headers[":path"]);
    const old = srv.sessions.indexOf(stream.session as http2.ServerHttp2Session) === 0;
    seen.push(`${path} ${old ? "old" : "new"}`);
    if (path === "/first" || !old) return reply(stream, () => ok(stream, path));
    if (path === "/second") {
      secondId = stream.id!;
      return reply(stream, () => sawSecond());
    }
    // `/third`, after `/second` on the same connection: the server ends it, having read up to `/second` only.
    stream.session?.goaway(http2.constants.NGHTTP2_INTERNAL_ERROR, secondId);
  });
  t.after(srv.close);
  const fetch = h2(t);

  assert.equal(await (await fetch(`${srv.origin}/first`, { method: "POST", body: "1" })).text(), "/first");
  const two = fetch(`${srv.origin}/second`, { method: "POST", body: "2" }).then((r) => r.text(), (e: unknown) => e);
  await second;
  const three = await fetch(`${srv.origin}/third`, { method: "POST", body: "3" });
  assert.equal(await three.text(), "/third", "never read: sent again, on a new connection");
  const error = await two;
  assert.ok(error instanceof TypeError && error.message === "fetch failed", "maybe read: not sent again");
  assert.deepEqual(seen, ["/first old", "/second old", "/third old", "/third new"]);
});

test("a kept connection that died while idle: the request goes again on a new one", async (t) => {
  const srv = await server((stream, _headers, n) => {
    // The second request arrives on a connection that has gone stale: it is cut, as a NAT that forgot it would.
    if (n === 2) {
      srv.sockets[0]!.destroy();
      return;
    }
    ok(stream, `answer ${n}`);
  });
  t.after(srv.close);
  const fetch = h2(t);

  assert.equal(await (await fetch(`${srv.origin}/`)).text(), "answer 1");
  assert.equal(await (await fetch(`${srv.origin}/`)).text(), "answer 3");
  assert.equal(srv.sockets.length, 2);
});

test("a connection that went quiet: the request times out, the session fails a PING and the next request connects again", async (t) => {
  const srv = await server((stream) => ok(stream));
  t.after(srv.close);
  // A TCP proxy in front of it that can start dropping everything without a word, as a firewall would.
  let quiet = false;
  const links: Socket[] = [];
  const proxy = createNetServer((client) => {
    const upstream = connect(srv.port, "127.0.0.1");
    links.push(client, upstream);
    client.on("data", (d) => void (quiet || upstream.write(d)));
    upstream.on("data", (d) => void (quiet || client.write(d)));
    client.on("error", () => undefined);
    upstream.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const l of links) l.destroy();
    proxy.close();
  });
  const origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const fetch = h2(t, { connectTimeoutMs: 100 });

  assert.equal(await (await fetch(`${origin}/`)).text(), "ok");
  quiet = true;
  await assert.rejects(fetch(`${origin}/`, { signal: AbortSignal.timeout(50) }), { name: "TimeoutError" });
  await tick(200);
  assert.equal(fetch.sessions, 0, "no PING answer: given up");
  quiet = false;
  assert.equal(await (await fetch(`${origin}/`)).text(), "ok");
  assert.equal(srv.sessions.length, 2);
});

test("a new connection that fails is not tried again: the error is fetch's, with the cause", async (t) => {
  const srv = await server(() => {
    for (const s of srv.sockets) s.destroy();
  });
  t.after(srv.close);
  const fetch = h2(t);
  const error = await fetch(`${srv.origin}/`, { method: "POST", body: "x" }).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof TypeError);
  assert.equal(error.message, "fetch failed");
  assert.ok(error.cause);
  assert.equal(srv.streams(), 1);

  // Nothing listening at all.
  const closed = await server(() => undefined);
  await closed.close();
  const refused = await fetch(`${closed.origin}/`).then(() => null, (e: unknown) => e);
  assert.ok(refused instanceof TypeError);
  assert.equal((refused.cause as { code?: string }).code, "ECONNREFUSED");
});

test("a signal that aborts cancels the stream and rejects with its reason; one already aborted sends nothing", async (t) => {
  let cancelled: number | undefined;
  const srv = await server((stream, headers) => {
    if (headers[":path"] === "/hang") {
      stream.on("close", () => {
        cancelled = stream.rstCode;
      });
      return;
    }
    // Headers now, the body never: a read of it is cut by the signal.
    stream.respond({ ":status": 200 });
    stream.write("part");
  });
  t.after(srv.close);
  const fetch = h2(t);

  const timeout = await fetch(`${srv.origin}/hang`, { signal: AbortSignal.timeout(50) }).then(() => null, (e: unknown) => e);
  assert.equal((timeout as Error).name, "TimeoutError", "the signal's own reason, as fetch rejects with it");
  await tick(20);
  assert.equal(cancelled, NGHTTP2_CANCEL);

  const controller = new AbortController();
  const res = await fetch(`${srv.origin}/slow-body`, { signal: controller.signal });
  assert.equal(res.status, 200);
  const reading = res.text();
  controller.abort(new Error("enough"));
  await assert.rejects(reading, /enough/);

  const before = srv.streams();
  await assert.rejects(fetch(`${srv.origin}/hang`, { signal: AbortSignal.abort(new Error("already")) }), /already/);
  assert.equal(srv.streams(), before);
});

test("bodies: a large one streams through whole, statuses without one have none", async (t) => {
  const big = Buffer.alloc(1024 * 1024, 7);
  const srv = await server((stream, headers) => {
    if (headers[":path"] === "/big") {
      stream.respond({ ":status": 200 });
      stream.end(big);
    } else {
      stream.respond({ ":status": headers[":path"] === "/none" ? 204 : 200 });
      stream.end();
    }
  });
  t.after(srv.close);
  const fetch = h2(t);
  const res = await fetch(`${srv.origin}/big`);
  const got = new Uint8Array(await res.arrayBuffer());
  assert.equal(got.length, big.length);
  assert.ok(got.every((b) => b === 7));
  const none = await fetch(`${srv.origin}/none`);
  assert.equal(none.status, 204);
  assert.equal(none.body, null);
  const head = await fetch(`${srv.origin}/head`, { method: "HEAD" });
  assert.equal(head.body, null);
});

test("close() ends the sessions; the fetch connects again afterwards. An idle session closes by itself", async (t) => {
  const srv = await server((stream) => ok(stream));
  t.after(srv.close);
  const fetch = h2(t);
  await (await fetch(`${srv.origin}/`)).text();
  assert.equal(fetch.sessions, 1);
  await fetch.close();
  assert.equal(fetch.sessions, 0);
  await tick(20);
  assert.ok(srv.sessions[0]!.closed || srv.sessions[0]!.destroyed);
  assert.equal(await (await fetch(`${srv.origin}/`)).text(), "ok");
  assert.equal(srv.sessions.length, 2);

  const brief = h2(t, { idleTimeoutMs: 50 });
  await (await brief(`${srv.origin}/`)).text();
  assert.equal(brief.sessions, 1);
  await tick(200);
  assert.equal(brief.sessions, 0);
});

test("an idle session lets the process exit; a request in flight keeps it alive until it is answered", async (t) => {
  const srv = await server((stream) => setTimeout(() => ok(stream, "late"), 300));
  t.after(srv.close);
  const module = new URL("../src/runtime/http2.ts", import.meta.url).href;
  const script = (close: boolean) => `
    import { http2Fetch } from ${JSON.stringify(module)};
    const fetch = http2Fetch();
    const res = await fetch(process.env.ORIGIN + "/");
    // One string: console.log colours numbers when the test runner runs in a terminal (FORCE_COLOR).
    console.log(\`\${res.status} \${await res.text()} \${fetch.sessions}\`);
    ${close ? 'await fetch.close(); console.log("closed " + fetch.sessions);' : ""}
  `;
  const node = async (close: boolean) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script(close)], { env: { ...process.env, ORIGIN: srv.origin } });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.stderr.on("data", (c: Buffer) => (out += c.toString()));
    const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { code, out: out.trim() };
  };

  const started = Date.now();
  const left = await node(false);
  assert.equal(left.code, 0, left.out);
  assert.equal(left.out, "200 late 1", "answered, with its session still open");
  assert.ok(Date.now() - started < 4000, "and gone without close()");

  // An `await close()` as a script's last line finishes too, instead of the process leaving under it (exit 13).
  const closed = await node(true);
  assert.equal(closed.code, 0, closed.out);
  assert.equal(closed.out, "200 late 1\nclosed 0");
});

test("over TLS, ALPN h2, with a CA of our own", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "direct-push-tls-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const made = spawnSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost",
    "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"),
  ]);
  if (made.status !== 0) return t.skip("openssl is not available to make a certificate");
  const key = readFileSync(join(dir, "key.pem"), "utf8");
  const cert = readFileSync(join(dir, "cert.pem"), "utf8");
  const srv = await server((stream) => ok(stream, `tls ${(stream.session?.socket as { alpnProtocol?: string } | undefined)?.alpnProtocol}`), { secure: { key, cert } });
  t.after(srv.close);

  const fetch = h2(t, { connectOptions: { ca: cert } });
  assert.equal(await (await fetch(`${srv.origin}/`)).text(), "tls h2");

  const strict = h2(t);
  const error = await strict(`${srv.origin}/`).then(() => null, (e: unknown) => e);
  assert.ok(error instanceof TypeError, "an unknown CA fails like fetch");
});

test("the APNs sender over http2Fetch against a fake APNs: environments, a dead token, one connection per host", async (t) => {
  const key = await p8();
  const answer = (host: "production" | "sandbox"): Handler => (stream, headers) =>
    reply(stream, () => {
      const token = String(headers[":path"]).split("/").pop();
      if (!String(headers.authorization).startsWith("bearer ") || headers["apns-topic"] !== "com.example.app") {
        stream.respond({ ":status": 403 });
        return stream.end(JSON.stringify({ reason: "InvalidProviderToken" }));
      }
      if (token === hexToken("b") && host === "production") {
        stream.respond({ ":status": 400, "apns-id": "id-b" });
        return stream.end(JSON.stringify({ reason: "BadDeviceToken" }));
      }
      if (token === hexToken("c")) {
        stream.respond({ ":status": 410, "apns-id": "id-c" });
        return stream.end(JSON.stringify({ reason: "Unregistered", timestamp: 1764400000000 }));
      }
      stream.respond({ ":status": 200, "apns-id": `id-${host}` });
      stream.end();
    });
  const production = await server(answer("production"));
  const sandbox = await server(answer("sandbox"));
  t.after(production.close);
  t.after(sandbox.close);
  const h2fetch = h2(t);
  // APNs' hosts are fixed: the requests are pointed at the fakes on their way out.
  const toFakes = ((input: RequestInfo | URL, init?: RequestInit) =>
    h2fetch(String(input).replace(APNS_HOSTS.production, production.origin).replace(APNS_HOSTS.sandbox, sandbox.origin), init)) as typeof fetch;

  const push = createPush({ apns: apns({ keyId: "KEY1234567", teamId: "TEAM123456", privateKey: key.pem, topic: "com.example.app", fetch: toFakes }) });
  const devices: Device[] = [
    ...Array.from({ length: 10 }, (): Device => ({ platform: "apns", token: hexToken("a"), env: "production" })),
    { platform: "apns", token: hexToken("b") },
    { platform: "apns", token: hexToken("c"), env: "production" },
  ];
  const results = await push.send(devices, { title: "Hi" });
  assert.ok(results.slice(0, 10).every((r) => r.ok && r.id === "id-production"));
  assert.deepEqual([results[10]!.ok, results[10]!.env, results[10]!.id], [true, "sandbox", "id-sandbox"]);
  assert.deepEqual([results[11]!.dead, results[11]!.invalidSince], [true, 1764400000000]);
  assert.equal(production.sessions.length, 1);
  assert.equal(sandbox.sessions.length, 1);
});
