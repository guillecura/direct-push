/**
 * APNs' connections on node:http2, one set per key, for `direct-push/node`.
 *
 * Apple asks three things of a provider's connections: reuse them across pushes, never send two teams' tokens on
 * one ("APNs doesn't support authentication tokens from multiple developer accounts over a single connection"), and
 * never renew the token on one more often than every 20 minutes. A sender keeps its own provider token, so senders
 * of two teams, or of one key built again on every request, sharing one connection would break the last two: the
 * second team's pushes are refused, and every new sender's token is a renewal (`TooManyProviderTokenUpdates`).
 *
 * So each key (team, key id and the key itself) gets its own `http2Fetch` (a session per APNs host) and its own
 * provider token, made once and handed to every sender of that key in the process.
 */

import { apnsKey, apnsSender, providerToken, type ApnsOptions } from "../senders/apns.ts";
import type { Cached } from "../senders/jwt.ts";
import { createPush, isSender, type Push, type PushOptions } from "../push.ts";
import type { Sender } from "../message.ts";
import { http2Fetch, type Http2Fetch } from "./http2.ts";

/** One APNs key's connection (a session per APNs host) and provider token. */
interface Key {
  fetch: Http2Fetch;
  token: Cached<string>;
}

/**
 * The connections of every key used through it, and a `fetch` that closes and counts them all. `connect` makes each
 * key's fetch: `http2Fetch()`, or one a test points at a fake APNs.
 */
export function apnsConnections(connect: () => Http2Fetch = () => http2Fetch()) {
  const keys = new Map<string, Key>();
  // For a request wired by hand to it (`fetch: apnsFetch` given to something that isn't a sender of this module).
  const plain = connect();

  const keyOf = (o: ApnsOptions): Key => {
    const { keyId, teamId, privateKey } = apnsKey(o);
    // The key's text too: a key id given with another key (a typo, a rotation) signs other tokens, so it gets a
    // connection of its own instead of renewing the token of one in use.
    const id = `${teamId}\u0000${keyId}\u0000${privateKey}`;
    let key = keys.get(id);
    if (!key) {
      key = { fetch: connect(), token: providerToken(keyId, teamId, privateKey) };
      keys.set(id, key);
    }
    return key;
  };

  const fetch = Object.defineProperties(((input, init) => plain(input, init)) as typeof globalThis.fetch, {
    close: {
      value: async (): Promise<void> => {
        await Promise.all([plain, ...[...keys.values()].map((k) => k.fetch)].map((f) => f.close()));
      },
    },
    sessions: { get: () => [...keys.values()].reduce((n, k) => n + k.fetch.sessions, plain.sessions) },
  }) as Http2Fetch;

  /** A fetch of the caller's own (not this one, which stands for "the key's connection"): it wins. */
  const own = (f: typeof globalThis.fetch | undefined) => (f && f !== fetch ? f : undefined);

  const apns = (o: ApnsOptions): Sender => {
    if (own(o.fetch)) return apnsSender(o);
    const key = keyOf(o);
    return apnsSender({ ...o, fetch: key.fetch }, key.token);
  };

  return {
    fetch,
    apns,
    createPush(o: PushOptions = {}): Push {
      if (!o.apns || isSender(o.apns) || own(o.apns.fetch) || o.fetch) return createPush(o);
      return createPush({ ...o, apns: apns(o.apns) });
    },
  };
}
