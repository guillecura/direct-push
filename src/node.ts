/**
 * Everything from the root, with APNs over node:http2: for Node, Bun, Vercel's and Netlify's Node functions, Lambda.
 *
 * APNs takes HTTP/2 only, and Node's global fetch speaks HTTP/1.1 to it (it fails with "Response does not match the
 * HTTP/1.1 protocol"; Bun's with "Malformed_HTTP_Response"). Here `apns()` and `createPush()` send APNs pushes over
 * node:http2: one connection per APNs host for each key (team and key id), shared by the whole process, with one
 * provider token per key on it. So a push server, several apps in one process, or a handler that builds its push on
 * every request keep reusing one connection and one token for a key, never two teams' tokens on one connection, as
 * Apple asks. FCM and Web Push keep the global fetch, which they are fine with.
 *
 * A fetch given in the options still wins (the sender's own first, then `createPush`'s), so tests and proxies work
 * as they do from the root.
 */

import type { ApnsOptions } from "./senders/apns.ts";
import type { Push, PushOptions } from "./push.ts";
import type { Sender } from "./message.ts";
import type { Http2Fetch } from "./runtime/http2.ts";
import { apnsConnections } from "./runtime/connections.ts";

export * from "./index.ts";
export { http2Fetch, type Http2Fetch, type Http2FetchOptions } from "./runtime/http2.ts";

const connections = apnsConnections();

/**
 * The HTTP/2 connections APNs pushes take here unless given another fetch, one per APNs host for each key in use.
 * Their idle sessions let the process exit; `await apnsFetch.close()` closes them all now (a server shutting down, a
 * test, a CLI that is done), and `apnsFetch.sessions` counts them. Given as a sender's `fetch`, it means the same as
 * none: that key's connection.
 */
export const apnsFetch: Http2Fetch = connections.fetch;

/** `apns()` from the root, on its key's connection and provider token unless a fetch is given. */
export function apns(o: ApnsOptions): Sender {
  return connections.apns(o);
}

/** `createPush()` from the root, with APNs pushes on their key's connection unless a fetch is given (APNs' own or the push's). */
export function createPush(o: PushOptions = {}): Push {
  return connections.createPush(o);
}
