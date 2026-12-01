/**
 * A fetch over node:http2, for APNs on Node (and Bun, Vercel, Lambda: anything with node:http2).
 *
 * APNs speaks HTTP/2 and nothing else. Node's global fetch (undici) speaks HTTP/1.1 unless told otherwise, so a push
 * to api.push.apple.com never gets an answer from APNs; Deno's fetch negotiates HTTP/2 by itself and needs none of
 * this. This is the small part of fetch the senders use, `(url, { method, headers, body, signal }) → Response`, on
 * node:http2, with what APNs asks of a client:
 *
 * - **One connection per origin, kept.** Apple asks for connections to be reused across pushes, and treats opening
 *   and closing them quickly as a denial-of-service attack. Every request to an origin goes on its one session, as
 *   many at once as the server's SETTINGS allow (APNs starts at one and raises it once a token checks out); the
 *   rest wait in that session's queue, not on new connections. Until a new session has the server's SETTINGS it
 *   sends one at a time: a burst sent before them is what a server that takes one refuses.
 * - **A new one when the server ends it.** APNs sends GOAWAY now and then (a deploy, a connection that lived long
 *   enough); the session leaves the pool at once, so the next request connects again, while the requests it already
 *   took finish on it. A request the server provably never read is sent once more, on a new connection when the old
 *   one is gone: one it refused (REFUSED_STREAM), one past the last stream its GOAWAY says it took, one the session
 *   wouldn't take. So is one written to a kept connection that died while it sat idle without a word (a NAT that
 *   forgot it, a laptop that slept): it most likely never got there, but it may have, so a push can, rarely, arrive
 *   twice. One the server may have read before it ended the connection with an error, or on a connection that
 *   failed its PING (below), is not sent again here: it fails, and whoever retries it knows it may be a second time.
 *   Anything that fails does so as fetch does, with a `TypeError` whose `cause` says why.
 * - **A connection that went quiet is let go.** One that died without a word (a firewall that drops instead of
 *   resetting, a function frozen and thawed) shows up as a request that times out. Its session is then sent a PING;
 *   no answer in `connectTimeoutMs` and it is closed, so the next request connects again instead of timing out too.
 * - **It lets the process exit.** An idle session is unref'd, so a script, a test or a CLI ends when its work does;
 *   while a request is in flight its session is ref'd, so an `await` on it at the top level is not cut short. A
 *   session nobody has used for five minutes is closed; `close()` closes them all now (a server shutting down, a
 *   serverless handler that wants to be frozen with nothing open).
 *
 * Not fetch's: redirects (APNs and FCM never redirect), cookies, caches, proxies, `credentials`, `mode`.
 */

import * as http2 from "node:http2";

const { NGHTTP2_CANCEL, NGHTTP2_REFUSED_STREAM } = http2.constants;

export interface Http2FetchOptions {
  /** A session no request has used for this long is closed: 5 minutes unless given; 0 keeps it until the server ends it. */
  idleTimeoutMs?: number;
  /**
   * How long connecting (TCP, TLS, the first SETTINGS) may take, and a PING after a request timed out, before the
   * session is given up: 10 s unless given.
   */
  connectTimeoutMs?: number;
  /** Passed to `http2.connect` for every origin: a CA for a private server, a client certificate, `lookup`, … */
  connectOptions?: http2.SecureClientSessionOptions;
}

/** A fetch for HTTP/2 origins (https, or h2c on http), with `close()` for the sessions it keeps. */
export interface Http2Fetch {
  (input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  /** Closes every session it keeps; requests in flight finish first. It still works afterwards: it connects again. */
  close(): Promise<void>;
  /** How many sessions it keeps open now (one per origin at most). */
  readonly sessions: number;
}

interface Pooled {
  session: http2.ClientHttp2Session;
  /** Requests in flight on it: while there are any, it keeps the process alive. */
  active: number;
  /** Responses it has given: a session that has given one is a kept connection, not a new one. */
  answered: number;
  /** A PING is out to see whether it is still there. */
  pinging: boolean;
  /** The last stream the server's GOAWAY says it took: the ones after it were never read. */
  goawayLast?: number;
  /** It was let go for a PING that went unanswered: what was in flight on it may have got there. */
  pingFailed: boolean;
}

/** Headers that belong to one HTTP/1.1 connection, which HTTP/2 forbids (node:http2 throws on them). */
const CONNECTION_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "host", "te"]);

/** Errors that mean the session itself died under the request, before an answer: worth one more try on a new one. */
const SESSION_GONE = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ERR_HTTP2_GOAWAY_SESSION",
  "ERR_HTTP2_INVALID_SESSION",
  "ERR_HTTP2_SESSION_ERROR",
  "ERR_HTTP2_STREAM_CANCEL",
  "ERR_STREAM_PREMATURE_CLOSE",
]);

export function http2Fetch(o: Http2FetchOptions = {}): Http2Fetch {
  const idleTimeoutMs = o.idleTimeoutMs ?? 5 * 60 * 1000;
  const connectTimeoutMs = o.connectTimeoutMs ?? 10_000;
  const pool = new Map<string, Pooled>();

  function session(origin: string): Pooled {
    const kept = pool.get(origin);
    if (kept && !kept.session.closed && !kept.session.destroyed) return kept;

    // One stream at a time until the server's SETTINGS say how many (they replace this as they arrive, with no
    // limit when they give none): Node assumes 100, and a burst sent before them on a fresh connection is refused by
    // a server that takes one, such as APNs at first, with each request's one more try spent.
    const s = http2.connect(origin, { peerMaxConcurrentStreams: 1, ...o.connectOptions });
    const p: Pooled = { session: s, active: 0, answered: 0, pinging: false, pingFailed: false };
    pool.set(origin, p);
    // Out of the pool the moment it can't take new requests; the ones it has finish on it.
    const forget = () => {
      if (pool.get(origin) === p) pool.delete(origin);
    };
    s.on("goaway", (_code: number, last: number) => {
      p.goawayLast = last;
      forget();
    });
    s.on("close", forget);
    // Each request hears about it on its own stream; an 'error' nobody listens to would throw.
    s.on("error", forget);

    const connecting = setTimeout(() => {
      forget();
      s.destroy(Object.assign(new Error(`connect timeout after ${connectTimeoutMs} ms`), { code: "ETIMEDOUT" }));
    }, connectTimeoutMs);
    connecting.unref();
    s.once("connect", () => clearTimeout(connecting));
    s.once("close", () => clearTimeout(connecting));

    if (idleTimeoutMs > 0) {
      s.setTimeout(idleTimeoutMs, () => {
        forget();
        s.close();
      });
    }
    s.unref();
    return p;
  }

  /** After a request on it timed out: a session that doesn't answer a PING either is gone, whatever its socket thinks. */
  function check(p: Pooled) {
    const s = p.session;
    if (p.pinging || s.closed || s.destroyed) return;
    p.pinging = true;
    const silent = setTimeout(() => {
      p.pingFailed = true;
      s.destroy(Object.assign(new Error(`no answer to a PING in ${connectTimeoutMs} ms`), { code: "ETIMEDOUT" }));
    }, connectTimeoutMs);
    silent.unref();
    const answered = (error: Error | null) => {
      clearTimeout(silent);
      p.pinging = false;
      if (error && !s.destroyed) {
        p.pingFailed = true;
        s.destroy(error);
      }
    };
    try {
      if (!s.ping(answered)) answered(new Error("PING not sent"));
    } catch (error) {
      answered(error instanceof Error ? error : new Error(String(error)));
    }
  }

  function hold(p: Pooled) {
    p.active += 1;
    if (p.active === 1 && !p.session.destroyed) p.session.ref();
  }

  function release(p: Pooled) {
    p.active -= 1;
    // A session that is closing stays held until it has: its last stream ends just before it does, and letting go
    // then would leave an `await close()` with nothing to wait on.
    if (p.active === 0 && !p.session.destroyed && !p.session.closed) p.session.unref();
  }

  /** One try on the origin's session; `again` is the one more try a request that never reached the server gets. */
  function attempt(url: URL, headers: http2.OutgoingHttpHeaders, body: Uint8Array | null, signal: AbortSignal | undefined, again: boolean): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      const p = session(url.origin);
      const reused = p.answered > 0;
      let settled = false;
      let stream: http2.ClientHttp2Stream | undefined;
      let held = false;
      let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
      let ended = false;

      const done = () => {
        signal?.removeEventListener("abort", onAbort);
        if (held) {
          held = false;
          release(p);
        }
      };

      const fail = (error: unknown, notTaken = false) => {
        if (settled) return;
        settled = true;
        done();
        if (signal?.aborted) return reject(signal.reason);
        const code = (error as { code?: unknown } | null)?.code;
        // Provably never read: refused, past the GOAWAY's last stream (or still queued, with no id yet), or never
        // taken by the session at all.
        const refused = stream?.rstCode === NGHTTP2_REFUSED_STREAM;
        const last = p.goawayLast;
        const past = last !== undefined && stream !== undefined && (stream.id === undefined || stream.id > last);
        // A kept connection that died under it with no GOAWAY and no failed PING: one that went stale while idle.
        const died = p.session.destroyed || (typeof code === "string" && SESSION_GONE.has(code));
        const stale = reused && died && last === undefined && !p.pingFailed;
        if (!again && (refused || past || notTaken || stale)) {
          resolve(attempt(url, headers, body, signal, true));
          return;
        }
        // A stream cancelled because its session died says why in its own cause (ECONNREFUSED, a TLS error): that is
        // the one worth showing, as fetch's does.
        const why = code === "ERR_HTTP2_STREAM_CANCEL" ? ((error as { cause?: unknown }).cause ?? error) : error;
        reject(new TypeError("fetch failed", { cause: why }));
      };

      function onAbort() {
        stream?.close(NGHTTP2_CANCEL);
        if (!settled) {
          settled = true;
          done();
          check(p);
          reject(signal!.reason);
        } else if (controller && !ended) {
          ended = true;
          controller.error(signal!.reason);
        }
      }

      hold(p);
      held = true;
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        stream = p.session.request(headers, { endStream: body === null });
      } catch (error) {
        // A session that stopped taking requests in the same moment it was picked (GOAWAY, closed): never reached it.
        fail(error, true);
        return;
      }

      stream.on("response", (h) => {
        if (settled) return;
        const status = Number(h[":status"]);
        const out = new Headers();
        for (const [name, value] of Object.entries(h)) {
          if (name.startsWith(":") || value === undefined) continue;
          for (const v of Array.isArray(value) ? value : [value]) out.append(name, String(v));
        }
        const empty = headers[":method"] === "HEAD" || status === 204 || status === 205 || status === 304;
        let res: Response;
        try {
          res = new Response(empty ? null : new ReadableStream<Uint8Array>({
            start(c) {
              controller = c;
            },
            pull() {
              stream?.resume();
            },
            cancel() {
              ended = true;
              stream?.close(NGHTTP2_CANCEL);
            },
          }), { status, headers: out });
        } catch (error) {
          stream?.close(NGHTTP2_CANCEL);
          fail(error);
          return;
        }
        Object.defineProperty(res, "url", { value: url.href });
        settled = true;
        p.answered += 1;
        if (empty) {
          ended = true;
          stream?.resume();
        }
        resolve(res);
      });

      stream.on("data", (chunk: Uint8Array) => {
        if (!controller || ended) return;
        // Copied: the stream's buffers are its own, the body's reader keeps what it is given.
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 1) <= 0) stream?.pause();
      });
      stream.on("end", () => {
        if (controller && !ended) {
          ended = true;
          controller.close();
        }
      });
      stream.on("error", (error) => {
        if (!settled) return fail(error);
        if (controller && !ended) {
          ended = true;
          controller.error(new TypeError("terminated", { cause: error }));
        }
      });
      stream.on("close", () => {
        if (!settled) {
          fail(Object.assign(new Error(`stream closed before a response (HTTP/2 error code ${stream?.rstCode})`), { code: "ERR_HTTP2_STREAM_ERROR" }));
          return;
        }
        done();
        if (controller && !ended) {
          ended = true;
          controller.error(new TypeError("terminated", { cause: new Error(`stream closed (HTTP/2 error code ${stream?.rstCode})`) }));
        }
      });

      if (body !== null) stream.end(body);
    });
  }

  const h2fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined) ?? undefined;
    signal?.throwIfAborted();
    // The Request does what fetch does with what it is given: the URL, the method's case, every kind of body. The
    // signal stays out of it (it is watched here), so a Request made per call leaves no listener on it.
    const req = new Request(input, { ...init, signal: null });
    const url = new URL(req.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError(`fetch failed: ${url.protocol} is not http: or https:`);

    const headers: http2.OutgoingHttpHeaders = {
      ":method": req.method,
      ":path": `${url.pathname}${url.search}`,
    };
    for (const [name, value] of req.headers) {
      if (name === "host") headers[":authority"] = value;
      else if (!CONNECTION_HEADERS.has(name)) headers[name] = value;
    }
    const body = req.body ? new Uint8Array(await req.arrayBuffer()) : null;
    if (body !== null) headers["content-length"] = body.length;
    signal?.throwIfAborted();
    return attempt(url, headers, body, signal, false);
  };

  return Object.defineProperties(h2fetch, {
    close: {
      value: async (): Promise<void> => {
        const open = [...pool.values()];
        pool.clear();
        await Promise.all(open.map(({ session: s }) => new Promise<void>((resolve) => {
          if (s.destroyed) return resolve();
          s.once("close", () => resolve());
          // Held while it closes: an `await close()` at the end of a script would otherwise see the process leave
          // first (an unref'd socket is all there is to wait on).
          s.ref();
          if (!s.closed) s.close();
        })));
      },
    },
    sessions: { get: () => pool.size },
  }) as Http2Fetch;
}
