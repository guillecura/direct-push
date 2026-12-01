/**
 * The server: a device registry and an outbox with retries, kept in a database,
 * as one `fetch(request)` and one `tick(now)`. Nothing here knows where it runs,
 * so it runs wherever a backend is:
 *
 *   const server = createPushServer({ sql, push: pushFromEnv(env), authorize });
 *   await server.fetch(request);           // the devices' routes, /tick, /messages
 *   await server.enqueue({ userId, message }); // from the app's own code
 *   await server.tick();                    // every minute, from a cron: sends what is due
 *
 * Ready-made: `direct-push/worker` (Cloudflare). Anything else that speaks
 * `Request`/`Response` (Supabase's Edge Functions, Deno, Bun, Vercel, Netlify)
 * holds `fetch` as it is; on Node, an adapter of a few lines.
 */

import type { Device, Message, Platform, Result } from "../message.ts";
import { MAX_SCOPES, createPush, isSender, type Push, type PushOptions } from "../push.ts";
import { handleApi } from "./api.ts";
import {
  deviceByToken,
  devicesOf,
  enabledDevices,
  normalToken,
  register,
  unregister,
  type DeviceMeta,
  type StoredDevice,
  type UnregisterOptions,
} from "./devices.ts";
import {
  defaultRender,
  enqueue,
  flush,
  keepAnswers,
  reportConfig,
  type Emit,
  type Group,
  type OutboxItem,
  type PushEvent,
  type TickSummary,
} from "./flush.ts";
import { migrate, withTables, type Sql } from "./sql.ts";

export type { Sql, Migration } from "./sql.ts";
export type { DeviceMeta, StoredDevice, UnregisterOptions } from "./devices.ts";
export type { Group, OutboxItem, PushEvent, QueuedRow, TickSummary } from "./flush.ts";
export { MIGRATIONS, migrate, outsideQuotes, withTables } from "./sql.ts";
export { DeviceError } from "./devices.ts";
export { OutboxError, defaultRender, KEEP_MS, LEASE_MS } from "./flush.ts";
export { TEST_MESSAGE } from "./api.ts";

export interface PushServerOptions {
  /** The database (`direct-push/sqlite`, `/postgres`, `/d1`). */
  sql: Sql;
  /** The services: their options (`pushFromEnv(env)` reads them from the environment), or a `createPush()` made already. */
  push: PushOptions | Push;
  /** The tables' prefix, so they sit beside an app's own: `push_` by default (`push_devices`, `push_outbox`). */
  tablePrefix?: string;
  /** Where the API answers: `/push` by default. */
  basePath?: string;
  /**
   * Whose request it is: the user's id, or null for nobody. The device routes need it, and are off without it.
   * Verify whatever the app already signs its users in with: a Supabase session JWT, the app's own, a cookie.
   */
  authorize?: (req: Request) => string | null | undefined | Promise<string | null | undefined>;
  /** The bearer a scheduler sends to `{basePath}/tick` (Vercel Cron sends its `CRON_SECRET` this way). The admin token works there too. */
  cronSecret?: string;
  /** The bearer for `{basePath}/messages` (queueing from another backend) and `{basePath}/tick`. Without it, `/messages` is off. */
  adminToken?: string;
  /**
   * One message from the rows of one user and one group key, in the language of `group.locale`; null sends nothing
   * (the rows are done). The default sends the newest row's `message`, else its data's `title` and `body`.
   */
  render?: (group: Group) => Message | null | undefined | Promise<Message | null | undefined>;
  /** Until when a user is not to be woken (quiet hours, do-not-disturb): their rows wait until then. Null for now. */
  quietUntil?: (userId: string, now: Date) => Date | null | undefined | Promise<Date | null | undefined>;
  /** A group still getting rows waits until it has had none for this long (0: it goes at the next tick). */
  debounceMs?: number;
  /** …but no longer than this after its first row (10 minutes). */
  maxDebounceMs?: number;
  /** How long a queued push is worth sending after it is due (a day), unless its item says. */
  lifetimeMs?: number;
  /** How many times a push is tried before it is given up on (5). */
  maxAttempts?: number;
  /** How many rows a tick takes at most (500); a group is never split to fit. */
  batch?: number;
  /**
   * How long a tick starts groups for (a minute): the groups it hasn't started by then go back to the queue, not
   * counted as a try, for the next tick. Keep it well under how long the platform lets a function run.
   */
  tickBudgetMs?: number;
  /**
   * The hosts a browser's endpoint may be on (`*.example.com` is any name under it): the browsers' push services,
   * `PUSH_SERVICES`, unless given. The web sender the server makes from `push`'s options sends to the same, unless
   * those options say; a `createPush()` handed over ready-made needs them in its own `web` options too.
   */
  pushServices?: readonly string[];
  /** How many devices a user keeps (20): registering one more forgets the one registered longest ago. */
  maxDevices?: number;
  /** Told of what needs knowing: our side wrong (`config`), rows given up on or retried, devices removed, each tick. Never waited on by a send. */
  observe?: (event: PushEvent) => void | Promise<void>;
}

export interface PushServer {
  /**
   * The API (see `handleApi`). `wait`, where the platform has one (a Worker's `ctx.waitUntil`), keeps `observe`
   * running after the answer; anything else in its place (Bun's and Deno's servers pass their own second argument)
   * is ignored, so `fetch: server.fetch` works as it is.
   */
  fetch(req: Request, wait?: (p: Promise<unknown>) => void): Promise<Response>;
  /** Sends what is due: one tick of the outbox. */
  tick(now?: Date | number): Promise<TickSummary>;
  /** Keeps a user's device (an upsert on its token); throws `DeviceError` for one that can't be. */
  register(userId: string, device: Device, meta?: DeviceMeta): Promise<StoredDevice>;
  /** Forgets a device by its token (a browser's endpoint); with `userId`, only if it is theirs. */
  unregister(token: string, userId?: string, o?: UnregisterOptions): Promise<boolean>;
  /** A user's devices, switched off ones too. */
  devices(userId: string): Promise<StoredDevice[]>;
  /** Queues pushes; answers how many were new (a `dedupeKey` already queued isn't). */
  enqueue(items: OutboxItem | readonly OutboxItem[]): Promise<number>;
  /**
   * Sends to a user's devices that are on, now, without the outbox; their answers are kept (gone devices removed,
   * environments learnt). `message` is one message for every device, or, like `render`, a function of a language
   * that is called once for each language among the devices (null sends those nothing). `platforms` sends only to
   * devices of those (`["web"]`).
   */
  send(userId: string, message: Message | ((locale: string | null) => Message | null | undefined), o?: SendOptions): Promise<Result[]>;
  /**
   * Keeps what the services answered about a user's devices, for pushes an app sends through `push` itself: gone
   * ones removed (an APNs one only if it didn't register again after Apple says it went), environments learnt, and
   * `observe` told of the rest. Answers how many devices were removed.
   */
  keep(userId: string, results: readonly Result[]): Promise<number>;
  /** The senders, for anything else. */
  readonly push: Push;
}

export interface SendOptions {
  /** Only the user's devices of these platforms; all unless given. */
  platforms?: Platform[];
}

/** Compares two secrets in a time that depends on neither where they differ nor how long the right one is. */
function same(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

const bearer = (req: Request) => (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "").trim();

/** A `createPush()` already made, rather than the options for one. */
const isPush = (p: PushOptions | Push): p is Push => typeof (p as Push).send === "function" && Array.isArray((p as Push).platforms);

function count(name: string, v: number | undefined, fallback: number, min: number): number {
  if (v === undefined) return fallback;
  if (!Number.isFinite(v) || v < min) throw new Error(`${name} is a number, ${min} or more`);
  return Math.floor(v);
}

/** The breaker's proof kept in `{meta}`, at most: the most recent, as many as `createPush` holds. */
const PROOF_KEPT = MAX_SCOPES;
/** A proof still in use is written again this often, so the most recent kept are the ones in use. */
const PROOF_REFRESH_MS = 60 * 60 * 1000;
/** The most recent proofs first: the times are milliseconds as text, so longer is later, and of one length the larger. */
const NEWEST_PROOF = `where key like 'proof:%' order by length(value) desc, value desc, key limit ?`;

export function createPushServer(o: PushServerOptions): PushServer {
  const sql = withTables(o.sql, o.tablePrefix ?? "push_");
  const services = o.pushServices;
  const options = (p: PushOptions): PushOptions =>
    services && p.web && !isSender(p.web) && !p.web.pushServices ? { ...p, web: { ...p.web, pushServices: services } } : p;
  const push = isPush(o.push) ? o.push : createPush(options(o.push));
  const registering = { pushServices: services, maxDevices: count("maxDevices", o.maxDevices, 20, 1) };
  const base = `/${(o.basePath ?? "/push").replace(/^\/+|\/+$/g, "")}`.replace(/^\/$/, "");
  const lifetimeMs = count("lifetimeMs", o.lifetimeMs, 24 * 60 * 60 * 1000, 1);
  const flushing = {
    sql,
    push,
    render: o.render ?? defaultRender,
    quietUntil: o.quietUntil,
    debounceMs: count("debounceMs", o.debounceMs, 0, 0),
    maxDebounceMs: count("maxDebounceMs", o.maxDebounceMs, 10 * 60 * 1000, 0),
    maxAttempts: count("maxAttempts", o.maxAttempts, 5, 1),
    batch: count("batch", o.batch, 500, 1),
    budgetMs: count("tickBudgetMs", o.tickBudgetMs, 60_000, 1),
  };

  let ready: Promise<void> | null = null;
  const prepare = () =>
    (ready ??= migrate(sql)
      .then(() => loadProof())
      .catch((e) => {
        ready = null;
        throw e;
      }));

  /**
   * What the breaker of `createPush` knows works (a configuration that has had a push taken), kept in `{meta}` so a
   * new process believes a stray token's "not ours" at once, instead of reporting it as our side until something
   * goes through. Each proof names the configuration it is for, so one kept before a key or a topic changed proves
   * nothing about the new one. Only the most recent `PROOF_KEPT` are read and kept (one in use is written again
   * every hour): a start never reads more than that, however many there once were.
   */
  /** Each proof written, and the time it was written with. */
  const kept = new Map<string, number>();
  async function loadProof(): Promise<void> {
    if (!push.proof) return;
    const rows = await sql.all<{ key: string; value: string }>(`select key, value from {meta} ${NEWEST_PROOF}`, [PROOF_KEPT]);
    for (const r of rows) {
      const scope = r.key.slice("proof:".length);
      push.proof.learn(scope, Number(r.value));
      kept.set(scope, Number(r.value));
    }
  }
  async function keepProof(): Promise<void> {
    if (!push.proof) return;
    const seen = push.proof.seen();
    let wrote = false;
    for (const [scope, at] of seen) {
      const written = kept.get(scope);
      if (written !== undefined && at - written < PROOF_REFRESH_MS) continue;
      try {
        await sql.run(`insert into {meta} (key, value) values (?, ?) on conflict (key) do update set value = excluded.value`, [`proof:${scope}`, String(at)]);
        kept.set(scope, at);
        wrote = true;
      } catch (e) {
        // Only a nicety for the next process: never worth failing what was sent.
        console.error("direct-push proof", e);
        return;
      }
    }
    // What the breaker let go of needn't be remembered as written: if it comes back, it is written again.
    for (const scope of kept.keys()) if (!seen.has(scope)) kept.delete(scope);
    if (!wrote) return;
    try {
      await sql.run(`delete from {meta} where key like 'proof:%' and key not in (select key from {meta} ${NEWEST_PROOF})`, [PROOF_KEPT]);
    } catch (e) {
      console.error("direct-push proof", e);
    }
  }

  /**
   * Events for `observe`, each in its own promise so a slow or failing observer never holds up or breaks a send.
   * Handed to `wait` when there is one; otherwise waited for before the call answers, so a platform that stops a
   * function once it has answered (most serverless ones) doesn't cut an alert off.
   */
  const events = (wait?: (p: Promise<unknown>) => void) => {
    const pending: Promise<unknown>[] = [];
    const emit: Emit = (event) => {
      if (!o.observe) return;
      const told = Promise.resolve()
        .then(() => o.observe!(event))
        .catch((e) => console.error("direct-push observe", e));
      if (wait) wait(told);
      else pending.push(told);
    };
    return { emit, settle: () => Promise.all(pending) };
  };

  const isAdmin = (req: Request) => !!o.adminToken && !!bearer(req) && same(bearer(req), o.adminToken);
  const mayTick = (req: Request) => (!!o.cronSecret && !!bearer(req) && same(bearer(req), o.cronSecret)) || isAdmin(req);

  async function tickWith(now: Date, emit: Emit): Promise<TickSummary> {
    await prepare();
    const started = Date.now();
    const summary = await flush(flushing, now, emit);
    await keepProof();
    emit({ kind: "tick", at: now.getTime(), ms: Date.now() - started, summary });
    return summary;
  }

  async function sendWith(
    userId: string,
    devices: readonly StoredDevice[],
    message: Message | ((locale: string | null) => Message | null | undefined),
    emit: Emit,
    report = true,
  ): Promise<Result[]> {
    if (devices.length === 0) return [];
    const results: Result[] = [];
    if (typeof message === "function") {
      // Once per language, as the tick renders: each device gets the words in its own.
      const byLocale = new Map<string | null, StoredDevice[]>();
      for (const d of devices) byLocale.set(d.locale, [...(byLocale.get(d.locale) ?? []), d]);
      for (const [locale, mine] of byLocale) {
        const m = message(locale);
        if (m && typeof m === "object") results.push(...(await push.send(mine.map((d) => d.device), m)));
      }
    } else {
      results.push(...(await push.send(devices.map((d) => d.device), message)));
    }
    await keepAnswers(sql, userId, results, emit);
    if (report) reportConfig(results, userId, [], emit);
    await keepProof();
    return results;
  }

  async function test(userId: string, token: string, message: Message, emit: Emit): Promise<Result | "off" | null> {
    await prepare();
    const d = await deviceByToken(sql, token);
    // Only the caller's own device: a stale token of another install must not count as delivered.
    if (!d || d.userId !== userId) return null;
    if (!d.enabled) return "off";
    // Any signed-in user can ask for a test push as often as they like: what it says about our side is in its own
    // answer, and never an alert (`config`), which they could otherwise raise at will. Pushes that matter still do.
    const [result] = await sendWith(userId, [d], message, emit, false);
    return result ?? null;
  }

  async function fetch(req: Request, wait?: (p: Promise<unknown>) => void): Promise<Response> {
    // Handed straight to a server, `fetch` gets its second argument: Bun's and Deno's give their server or the
    // connection's info, which is not a way to wait.
    const { emit, settle } = events(typeof wait === "function" ? wait : undefined);
    try {
      await prepare();
      const res = await handleApi(req, {
        base,
        authorize: o.authorize,
        mayTick,
        isAdmin,
        register: (userId, device, meta) => register(sql, userId, device as Device, meta, Date.now(), registering),
        unregister: (token, userId, u) => unregister(sql, token, userId, u),
        devices: (userId) => devicesOf(sql, userId),
        test: (userId, token, message) => test(userId, normalToken(token), message, emit),
        tick: () => tickWith(new Date(), emit),
        enqueue: (items) => enqueue(sql, items, lifetimeMs),
      });
      await settle();
      return res;
    } catch (e) {
      console.error("direct-push", e);
      await settle();
      return new Response(JSON.stringify({ error: "server error" }), {
        status: 500,
        headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*" },
      });
    }
  }

  return {
    fetch,
    push,
    async tick(now = new Date()) {
      const { emit, settle } = events();
      const summary = await tickWith(now instanceof Date ? now : new Date(now), emit);
      await settle();
      return summary;
    },
    async register(userId, device, meta) {
      await prepare();
      return register(sql, userId, device, meta, Date.now(), registering);
    },
    async unregister(token, userId, u) {
      await prepare();
      return unregister(sql, token, userId, u);
    },
    async devices(userId) {
      await prepare();
      return devicesOf(sql, userId);
    },
    async enqueue(items) {
      await prepare();
      const list: readonly OutboxItem[] = Array.isArray(items) ? items : [items as OutboxItem];
      return enqueue(sql, list, lifetimeMs);
    },
    async send(userId, message, so = {}) {
      await prepare();
      const { emit, settle } = events();
      const only = so.platforms ? new Set(so.platforms) : null;
      const devices = ((await enabledDevices(sql, [userId])).get(userId) ?? []).filter((d) => only === null || only.has(d.platform));
      const results = await sendWith(userId, devices, message, emit);
      await settle();
      return results;
    },
    async keep(userId, results) {
      await prepare();
      const { emit, settle } = events();
      const removed = await keepAnswers(sql, userId, results, emit);
      reportConfig(results, userId, [], emit);
      await keepProof();
      await settle();
      return removed;
    },
  };
}
