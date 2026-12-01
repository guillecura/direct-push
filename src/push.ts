/**
 * One door for every push: `createPush` takes the services that are configured and sends a message to any mix of
 * devices, each to its own service, a pool of them at a time.
 *
 * It never fails as a whole. Each device gets its result, in the order given, with what went wrong on it: a platform
 * that isn't configured is `skipped` (reason `not-configured`), so a missing key shows up instead of passing in
 * silence.
 *
 * And it holds back a mass deletion. A wrong topic makes APNs call every token `DeviceTokenNotForTopic`, a wrong
 * Firebase project makes FCM call every token `SENDER_ID_MISMATCH`, a changed VAPID key makes a push service say every
 * subscription is another key's: each looks like a dead device, and believing them would wipe every device. Two
 * guards stand in the way, each on its own for a platform (and on the web for each push service, so Chrome's answers
 * never outvote Safari's):
 *
 * - **Proof first.** Such an answer is believed only once the same configuration has had a push taken there: an
 *   `ok` in this call or an earlier one (or one a server kept from another process, through `proof`). A wrong setting
 *   never gets one, so it deletes nothing, however few devices or however fresh the process. Until then the answer is
 *   `config` (alert someone), and the device stays.
 * - **Most of them at once.** Even then, when at least three of the recent results say so and they are at least half
 *   of them, they are `config` too: a setting changed in the middle of a run. Recent means this call and the ones
 *   before it in the last ten minutes, so a server that sends user by user is covered as well as one big call.
 */

import {
  failure,
  skipped,
  type Device,
  type Message,
  type Platform,
  type Result,
  type Sender,
} from "./message.ts";
import { apns, type ApnsOptions } from "./senders/apns.ts";
import { fcm, type FcmOptions } from "./senders/fcm.ts";
import { webPush, type WebPushOptions } from "./senders/webpush.ts";

export interface PushOptions {
  apns?: ApnsOptions | Sender;
  fcm?: FcmOptions | Sender;
  web?: WebPushOptions | Sender;
  /** How many devices are sent to at once, 20 unless given. */
  concurrency?: number;
  /** The fetch every sender uses unless its own options give one. */
  fetch?: typeof fetch;
}

export interface Push {
  /** Sends `message` to each device; one result per device, in order. Never rejects. */
  send(devices: Device | readonly Device[], message: Message): Promise<Result[]>;
  /** The platforms that are configured. */
  readonly platforms: Platform[];
  /**
   * Where pushes have gone through with this configuration, and when: what lets a "this token isn't ours" answer be
   * believed. A server keeps it between processes, so a fresh one believes a stray token's answer at once.
   */
  readonly proof?: Proof;
}

/** The breaker's proof: scopes (a platform's configuration, on the web per push service) that have taken a push. */
export interface Proof {
  /** Each scope, with the last time a push went through there (ms). Only the scopes worth keeping elsewhere. */
  seen(): Map<string, number>;
  /** A scope known from elsewhere (another process) to have taken a push at `at`. */
  learn(scope: string, at: number): void;
}

export function isSender(x: unknown): x is Sender {
  return typeof x === "object" && x !== null && typeof (x as Sender).send === "function";
}

/** The breaker: how many of a platform's recent results look at, and for how long. */
const WINDOW_MS = 10 * 60 * 1000;
const WINDOW_SIZE = 200;
const BREAKER_MIN = 3;
/**
 * How many scopes the breaker holds at once, the least recently used let go first: a handful of platforms and push
 * services in practice, and never more however many hosts devices name. A proof let go only means that scope's
 * "not ours" answers are `config` again until it takes another push.
 */
export const MAX_SCOPES = 100;

/** The "dead" answers that are, when nothing proves the configuration right or most devices give them, ours instead. */
export function suspicious(r: Result): boolean {
  if (!r.dead) return false;
  switch (r.device.platform) {
    case "apns":
      return r.reason === "DeviceTokenNotForTopic";
    case "fcm":
      return r.reason?.startsWith("SENDER_ID_MISMATCH") === true;
    case "web":
      return r.status === 403;
  }
}

/** Where a device's answers count: its platform, and on the web its push service (each has its own reasons). */
function place(device: Device): string {
  if (device.platform !== "web") return device.platform;
  try {
    return `web ${new URL(device.endpoint).origin}`;
  } catch {
    return "web";
  }
}

export function createPush(o: PushOptions = {}): Push {
  const withFetch = <T extends { fetch?: typeof fetch }>(x: T): T => (o.fetch && !x.fetch ? { ...x, fetch: o.fetch } : x);
  const senders: Partial<Record<Platform, Sender>> = {};
  if (o.apns) senders.apns = isSender(o.apns) ? o.apns : apns(withFetch(o.apns));
  if (o.fcm) senders.fcm = isSender(o.fcm) ? o.fcm : fcm(withFetch(o.fcm));
  if (o.web) senders.web = isSender(o.web) ? o.web : webPush(withFetch(o.web));
  const concurrency = Math.max(1, Math.floor(o.concurrency ?? 20));

  /**
   * A scope names the configuration as well as the place (the sender's `id`: its team and topic, project, VAPID
   * key), so a proof kept from before a key or a topic changed proves nothing about the new one.
   */
  const scope = (device: Device): string => {
    const id = senders[device.platform]?.id;
    return id ? `${place(device)} ${id}` : place(device);
  };
  const recent = new Map<string, { at: number; suspicious: boolean }[]>();
  const proven = new Map<string, number>();
  /** The proven scopes a sender's id names: without one, a proof can't tell one configuration from the next. */
  const named = new Set<string>();
  /** A scope proven at `at`; past `MAX_SCOPES`, the one proven longest ago goes. */
  const prove = (s: string, at: number, isNamed: boolean) => {
    proven.set(s, at);
    if (isNamed) named.add(s);
    while (proven.size > MAX_SCOPES) {
      let oldest = s;
      for (const [k, t] of proven) if (t < proven.get(oldest)!) oldest = k;
      proven.delete(oldest);
      named.delete(oldest);
    }
  };
  const proof: Proof = {
    seen: () => new Map([...proven].filter(([s]) => named.has(s))),
    learn: (s, at) => {
      if (!Number.isFinite(at) || at <= (proven.get(s) ?? 0)) return;
      prove(s, at, true);
    },
  };

  /** Folds this call's results into the windows, and turns the suspicious ones nothing vouches for to `config`. */
  function breaker(results: Result[]): Result[] {
    const now = Date.now();
    const byScope = new Map<string, Result[]>();
    for (const r of results) {
      if (r.skipped) continue;
      const s = scope(r.device);
      byScope.set(s, [...(byScope.get(s) ?? []), r]);
      if (r.ok) prove(s, now, !!senders[r.device.platform]?.id);
    }
    const open = new Set<string>();
    for (const [s, mine] of byScope) {
      const window = [
        ...(recent.get(s) ?? []).filter((e) => now - e.at < WINDOW_MS),
        ...mine.map((r) => ({ at: now, suspicious: suspicious(r) })),
      ].slice(-WINDOW_SIZE);
      recent.delete(s);
      recent.set(s, window);
      const hits = window.filter((e) => e.suspicious).length;
      if (hits >= BREAKER_MIN && hits * 2 >= window.length) open.add(s);
    }
    // Windows with nothing left in the last ten minutes go, and past `MAX_SCOPES` the least recently used.
    for (const [s, window] of recent) {
      if (recent.size > MAX_SCOPES || now - (window[window.length - 1]?.at ?? 0) >= WINDOW_MS) recent.delete(s);
    }
    return results.map((r) => {
      if (!suspicious(r)) return r;
      const s = scope(r.device);
      return open.has(s) || !proven.has(s) ? { ...r, dead: false, config: true, retryable: false } : r;
    });
  }

  async function one(device: Device, message: Message): Promise<Result> {
    const platform = (device as { platform?: unknown }).platform;
    if (platform !== "apns" && platform !== "fcm" && platform !== "web") return skipped(device, "unknown-platform");
    const sender = senders[platform];
    if (!sender) return skipped(device, "not-configured");
    try {
      const r = await sender.send(device, message);
      // A sender of someone else's may answer about another device object: the result is always this one's.
      return r.device === device ? r : { ...r, device };
    } catch (error) {
      return failure(device, error);
    }
  }

  return {
    platforms: (["apns", "fcm", "web"] as const).filter((p) => senders[p] !== undefined),
    proof,
    async send(devices, message) {
      const list: readonly Device[] = Array.isArray(devices) ? devices : [devices as Device];
      const results = await pool(list, concurrency, (d) => one(d, message));
      return breaker(results);
    },
  };
}

/** Runs `run` over `items`, at most `limit` at a time, the results in the items' order. */
export async function pool<T, R>(items: readonly T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      results[i] = await run(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
