/**
 * The outbox: what is waiting to be sent, and the tick that sends it.
 *
 * ## At least once
 *
 * Marking a row sent when it is taken, before sending, is the usual shortcut:
 * a crash, a timeout or a 503 loses the push, and nothing is ever tried again.
 * Here a tick takes rows on a lease instead (`claimed_at`, and one more of
 * `attempts`), sends, and only then writes how it went: sent, failed, or back in
 * the queue for later. A tick that dies mid-way leaves its rows leased; when the
 * lease runs out another tick takes them again. So a push can go twice (a tick
 * that sent and died before writing it down) but is never lost on the way, and
 * `dedupe_key` keeps a cron that enqueues twice from queueing twice.
 *
 * ## One push per burst
 *
 * Rows of one user with the same `group_key` go out as one push: `render` gets
 * them all and writes one message ("3 new comments"). With `debounceMs`, a group
 * still getting rows waits until it has been quiet that long, so a burst goes out
 * once at its end, but never more than `maxDebounceMs` after its first row: a
 * group that never goes quiet would otherwise never go at all; a row without a
 * group key never waits. A tick takes whole groups, never part of one, so a burst
 * can't come out as two pushes because the batch ended in the middle of it, or
 * because two ticks ran at once (on Postgres each group is locked as a whole).
 *
 * ## What an answer does
 *
 * A device a service calls gone is removed (an APNs one only if it hasn't
 * registered again since Apple says it went), an APNs environment learnt is kept,
 * and the rows are: sent when any device took the push (or every device was gone);
 * back in the queue, a little later each time, when what failed can work later
 * (429, 5xx, the network), even if another platform's configuration is wrong;
 * failed, with the reason, when our side is wrong (a key, the topic) and no other
 * device can take it later, which `observe` is told of so someone can fix it.
 */

import { failure, type Message, type Platform, type Result } from "../message.ts";
import { pool, type Push } from "../push.ts";
import { enabledDevices, learnEnv, removeGone, type StoredDevice } from "./devices.ts";
import { chunks, marks, num, numOrNull, object, type Sql } from "./sql.ts";

/** One push to queue. */
export interface OutboxItem {
  userId: string;
  /** What kind of push it is, for `render` to pick its words by (and for whoever reads the table). */
  type?: string;
  /** What `render` builds the message from. The default reads `title` and `body` and sends the rest as the data. */
  data?: Record<string, unknown>;
  /** The message, ready to go: the default `render` sends it as it is. */
  message?: Message;
  /** Rows of one user with the same key go out as one push. Without one a row goes alone. */
  groupKey?: string;
  /** A second row with a key already queued is ignored, so a cron that runs twice queues once. */
  dedupeKey?: string;
  /** Not before then (now unless given). */
  sendAfter?: Date | number | string;
  /** Not after then: dropped as `expired`, and the push services are told the same. `lifetimeMs` after it is due unless given. */
  expiresAt?: Date | number | string;
  /** Only the user's devices of these platforms (`["web"]`: a reminder the phone already raised by itself); all unless given. */
  platforms?: Platform[];
}

/** A queued row, as `render` gets it. */
export interface QueuedRow {
  id: string;
  userId: string;
  type: string | null;
  data: Record<string, unknown> | null;
  message: Message | null;
  groupKey: string | null;
  dedupeKey: string | null;
  sendAfter: number;
  expiresAt: number;
  /** Tries so far, this one included. */
  attempts: number;
  createdAt: number;
  /** The platforms it is for; null for all. */
  platforms: Platform[] | null;
}

/** The rows of one user and one group key, for `render` to make one message of. */
export interface Group {
  userId: string;
  groupKey: string | null;
  /** The newest row's type. */
  type: string | null;
  /** Oldest first. */
  rows: QueuedRow[];
  /**
   * The language of the devices this message is for. `render` is called once per language among the user's devices
   * (most users have one), so each device gets the words in its own.
   */
  locale: string | null;
}

/** What a tick did, in rows. */
export interface TickSummary {
  /** Taken from the queue this tick. */
  claimed: number;
  /** Done: delivered to at least one device, or with nobody left to deliver to (`last_error` says which). */
  sent: number;
  /** Back in the queue after a failure that can work later. */
  retried: number;
  /** Given up on: our side is wrong, or the tries or the time ran out (`last_error` says why). */
  failed: number;
  /** Dropped unsent because their time was up. */
  expired: number;
  /** Back in the queue, not counted as a try: until the user's quiet hours end (`quietUntil`), or for the next tick (`tickBudgetMs` ran out). */
  deferred: number;
  /** Devices removed because a service said they are gone. */
  devicesRemoved: number;
}

/** What `observe` is told. */
export type PushEvent =
  /** Our side is wrong (a key, the topic, the sender id, VAPID, a platform not configured): someone should look. */
  | { kind: "config"; at: number; userId: string; rows: string[]; results: Result[] }
  /** Rows given up on. */
  | { kind: "failed"; at: number; userId: string; rows: string[]; reason: string }
  /** Rows back in the queue, until `sendAfter`. */
  | { kind: "retry"; at: number; userId: string; rows: string[]; reason: string; sendAfter: number }
  /** A device removed, gone for the service that served it. */
  | { kind: "removed"; at: number; userId: string; platform: Platform; token: string; reason?: string }
  /** A tick, done. */
  | { kind: "tick"; at: number; ms: number; summary: TickSummary };

export type Emit = (event: PushEvent) => void;

/** How long a tick holds the rows it took: another tick takes them again after this (the first one died). */
export const LEASE_MS = 10 * 60 * 1000;
/** How long rows are kept once done, to read what happened. */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
/** How many groups are sent at once (each to all of its user's devices). */
const GROUPS_AT_ONCE = 8;
/** Backoff: 2, 4, 8… minutes after each failed try, an hour at most. */
const MAX_BACKOFF_MS = 60 * 60 * 1000;

export class OutboxError extends Error {
  override name = "OutboxError";
}

// MARK: Enqueue

/**
 * A time given as a Date, milliseconds or an ISO string (what JSON carries), as whole milliseconds: the columns are
 * integers, and Postgres refuses a fraction (`Date.now() + 1234.5`, a Python `time.time() * 1000`) or a number no
 * date can be, which would come back as a 500 instead of the caller's 400.
 */
function instant(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  const ms = v instanceof Date ? v.getTime() : typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) throw new OutboxError(`${what} is a date`);
  return Math.round(ms);
}

const PLATFORMS: readonly Platform[] = ["apns", "fcm", "web"];

/** A row's platforms as given: a list of some of the three, or nothing for all. */
function platformList(v: unknown): Platform[] | null {
  if (v === undefined || v === null) return null;
  if (!Array.isArray(v) || v.length === 0 || !v.every((p) => PLATFORMS.includes(p as Platform))) {
    throw new OutboxError("platforms is a list of apns, fcm and web");
  }
  return PLATFORMS.filter((p) => v.includes(p));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const optionalText = (v: unknown, what: string): string | null => {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || v === "" || v.length > 1000) throw new OutboxError(`${what} is text`);
  return v;
};

/** Eleven values a row, eight rows a statement: under D1's hundred. */
const ROWS_AT_ONCE = 8;

/**
 * `created_at`, a millisecond apart at least within a process: rows queued together (in one call, in one burst)
 * keep the order they were queued in, which is how a group's rows are read and which of them is the newest.
 */
let lastCreated = 0;
const created = (now: number) => (lastCreated = Math.max(now, lastCreated + 1));

/** Queues pushes; answers how many were new (a `dedupeKey` already queued is not). */
export async function enqueue(sql: Sql, items: readonly OutboxItem[], lifetimeMs: number, now = Date.now()): Promise<number> {
  const seen = new Set<string>();
  const rows: unknown[][] = [];
  for (const item of items) {
    if (!isObject(item)) throw new OutboxError("an outbox item is an object");
    if (typeof item.userId !== "string" || item.userId === "") throw new OutboxError("userId is the user's id");
    if (item.data !== undefined && item.data !== null && !isObject(item.data)) throw new OutboxError("data is an object");
    if (item.message !== undefined && item.message !== null && !isObject(item.message)) throw new OutboxError("message is an object");
    const dedupe = optionalText(item.dedupeKey, "dedupeKey");
    if (dedupe !== null) {
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
    }
    const sendAfter = instant(item.sendAfter, "sendAfter") ?? now;
    // A message's own expiry is a JSON-proof number from here on: a Date would come back from the table as text.
    const message = item.message ? { ...item.message } : null;
    const messageExpiry = message ? instant(message.expiresAt, "message.expiresAt") : undefined;
    if (message && messageExpiry !== undefined) message.expiresAt = messageExpiry;
    const expiresAt = instant(item.expiresAt, "expiresAt") ?? messageExpiry ?? Math.max(now, sendAfter) + lifetimeMs;
    const platforms = platformList(item.platforms);
    rows.push([
      crypto.randomUUID(),
      item.userId,
      optionalText(item.type, "type"),
      item.data ? JSON.stringify(item.data) : null,
      message ? JSON.stringify(message) : null,
      optionalText(item.groupKey, "groupKey"),
      dedupe,
      sendAfter,
      expiresAt,
      created(now),
      platforms ? JSON.stringify(platforms) : null,
    ]);
  }
  let queued = 0;
  for (const part of chunks(rows, ROWS_AT_ONCE)) {
    const { changes } = await sql.run(
      `insert into {outbox} (id, user_id, type, data, message, group_key, dedupe_key, send_after, expires_at, created_at, platforms)
       values ${part.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")}
       on conflict (dedupe_key) do nothing`,
      part.flat(),
    );
    queued += changes;
  }
  return queued;
}

// MARK: Claim

interface OutboxRow {
  id: string;
  user_id: string;
  type: string | null;
  data: string | null;
  message: string | null;
  group_key: string | null;
  dedupe_key: string | null;
  send_after: unknown;
  expires_at: unknown;
  attempts: unknown;
  created_at: unknown;
  platforms?: string | null;
}

/** A row's platforms as stored (JSON, from the server or an app's SQL): anything else reads as all. */
function readPlatforms(v: unknown): Platform[] | null {
  if (typeof v !== "string" || v === "") return null;
  try {
    const list = JSON.parse(v) as unknown;
    if (!Array.isArray(list)) return null;
    const known = PLATFORMS.filter((p) => list.includes(p));
    return known.length > 0 ? known : null;
  } catch {
    return null;
  }
}

function readRow(r: OutboxRow): QueuedRow {
  return {
    id: r.id,
    userId: r.user_id,
    type: r.type,
    data: object<Record<string, unknown>>(r.data),
    message: object<Message>(r.message),
    groupKey: r.group_key,
    dedupeKey: r.dedupe_key,
    sendAfter: num(r.send_after),
    expiresAt: num(r.expires_at),
    attempts: num(r.attempts),
    createdAt: num(r.created_at),
    platforms: readPlatforms(r.platforms),
  };
}

/** A row's group: its key, or the row alone. Written apart so no key an app picks can be taken for a lone row. */
const GROUP = (t: string) => `case when ${t}group_key is null then 'row:' || ${t}id else 'key:' || ${t}group_key end`;

/**
 * Takes the due rows on a lease, whole groups only, oldest group first, up to `batch` rows (a first group larger
 * than that is taken whole too). One statement, so two ticks at once never take the same row, nor part of the same
 * group: SQLite and D1 run one writer at a time, and on Postgres a tick first locks each group it means to take (a
 * lock that ends with the statement, never waited for: a group another tick holds is left to it) and then skips the
 * rows another tick has locked.
 *
 * The debounce holds a group still getting rows; a row with no group key is alone, can't get more, and never waits.
 */
async function claim(
  sql: Sql,
  at: number,
  o: { batch: number; debounceMs: number; maxDebounceMs: number },
): Promise<QueuedRow[]> {
  const free = at - LEASE_MS;
  const due = `x.sent_at is null and x.send_after <= ? and (x.claimed_at is null or x.claimed_at <= ?)`;
  const groups = `due as (
       select x.user_id, ${GROUP("x.")} as g, count(*) as n, min(x.created_at) as oldest
       from {outbox} x
       where ${due}
       group by x.user_id, ${GROUP("x.")}
       having min(x.group_key) is null or max(x.created_at) <= ? or min(x.created_at) <= ?
     ),
     ranked as (
       select user_id, g, n, sum(n) over (order by oldest, user_id, g rows between unbounded preceding and current row) as upto
       from due
     )`;
  // Without a debounce nothing waits, not even a row queued a moment after this tick's clock.
  const waits = [at, free, o.debounceMs > 0 ? at - o.debounceMs : Number.MAX_SAFE_INTEGER, at - o.maxDebounceMs];
  const rows =
    sql.dialect === "postgres"
      ? // Row locks alone would let a second tick take the rows of a group the first hasn't locked yet: a burst out
        // as two pushes. So each group is locked first, by a transaction-scoped advisory lock on its user and key that
        // is tried, never waited for; one another tick holds is left to it, and a tick that gets it after the other
        // committed finds the rows taken.
        await sql.all<OutboxRow>(
          `with ${groups},
           wanted as materialized (select user_id, g from ranked where upto <= ? or upto = n),
           mine as materialized (
             select user_id, g from wanted
             where pg_try_advisory_xact_lock(hashtextextended(user_id || chr(31) || g, 0))
           )
           update {outbox} set claimed_at = ?, attempts = attempts + 1
           where id in (
             select x.id from {outbox} x
             join mine r on r.user_id = x.user_id and r.g = ${GROUP("x.")}
             where ${due}
             for update of x skip locked
           )
           returning *`,
          [...waits, o.batch, at, at, free],
        )
      : await sql.all<OutboxRow>(
          `with ${groups}
           update {outbox} set claimed_at = ?, attempts = attempts + 1
           where id in (
             select x.id from {outbox} x
             join ranked r on r.user_id = x.user_id and r.g = ${GROUP("x.")}
             where (r.upto <= ? or r.upto = r.n) and ${due}
           )
           returning *`,
          [...waits, at, o.batch, at, free],
        );
  return rows.map(readRow).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
}

/** The claimed rows by user and group key, each group oldest first, the groups by their oldest row. */
function groupRows(rows: readonly QueuedRow[]): Omit<Group, "locale">[] {
  const groups = new Map<string, Omit<Group, "locale">>();
  for (const row of rows) {
    const key = `${row.userId}\u0000${row.groupKey === null ? `row:${row.id}` : `key:${row.groupKey}`}`;
    const g = groups.get(key) ?? { userId: row.userId, groupKey: row.groupKey, type: null, rows: [] };
    g.rows.push(row);
    g.type = row.type;
    groups.set(key, g);
  }
  return [...groups.values()];
}

/**
 * The default `render`: the newest row's own message (in a burst the newest is the latest word), else its data's
 * `title` and `body`, with the rest of its data (and its type) as the data the app routes a tap by.
 */
export function defaultRender(group: Group): Message | null {
  const row = group.rows[group.rows.length - 1];
  if (!row) return null;
  if (row.message) return row.message;
  const { title, body, ...rest } = row.data ?? {};
  if (typeof title !== "string" && typeof body !== "string") return null;
  return {
    title: typeof title === "string" ? title : undefined,
    body: typeof body === "string" ? body : undefined,
    data: { ...(row.type ? { type: row.type } : {}), ...rest },
  };
}

// MARK: Answers

/** What a set of answers means for the rows they were for. */
export type Outcome =
  | { kind: "sent"; note: string | null }
  | { kind: "retry"; reason: string; retryAfter: number }
  | { kind: "failed"; reason: string; config: boolean };

/** A platform left unconfigured is our side; a push one platform can't take (silent on the web) is nobody's fault. */
const ourSide = (r: Result) => r.config || (r.skipped === true && r.reason === "not-configured");
const neutral = (r: Result) => r.skipped === true && r.reason !== "not-configured";

/** The reasons of some answers, each once, in a stable order: what `last_error` keeps. */
const reasons = (list: readonly Result[]) => [...new Set(list.map((r) => r.reason ?? `HTTP ${r.status}`))].sort().join(", ");

export function outcome(results: readonly Result[]): Outcome {
  if (results.length === 0) return { kind: "sent", note: "no-devices" };
  if (results.some((r) => r.ok)) return { kind: "sent", note: null };
  const live = results.filter((r) => !r.dead && !neutral(r));
  if (live.length === 0) {
    return { kind: "sent", note: results.some((r) => r.dead) ? "devices-gone" : reasons(results) };
  }
  const config = live.filter(ourSide);
  const others = live.filter((r) => !ourSide(r));
  // A device that can take the push later keeps the rows queued, even while another platform's configuration is
  // wrong (a key revoked, a platform left unset): `reportConfig` raises the alert on every try all the same.
  if (others.length > 0 && others.every((r) => r.retryable)) {
    return { kind: "retry", reason: reasons(live), retryAfter: Math.max(0, ...others.map((r) => r.retryAfter ?? 0)) };
  }
  if (config.length > 0) return { kind: "failed", reason: reasons(config), config: true };
  return { kind: "failed", reason: reasons(others.filter((r) => !r.retryable)), config: false };
}

/**
 * Keeps what the answers say about the devices: the gone ones removed, the environments learnt. Answers how many
 * were removed. `known` is updated too, so later groups in the same tick neither send to a removed device nor
 * learn an environment twice.
 */
export async function keepAnswers(
  sql: Sql,
  userId: string,
  results: readonly Result[],
  emit: Emit,
  known?: { gone: Set<string>; devices: Map<string, StoredDevice[]> },
): Promise<number> {
  let removed = 0;
  for (const r of results) {
    const token = r.device.platform === "web" ? r.device.endpoint : r.device.token;
    if (r.dead) {
      known?.gone.add(token);
      if (await removeGone(sql, token, r.invalidSince)) {
        removed += 1;
        emit({ kind: "removed", at: Date.now(), userId, platform: r.device.platform, token, reason: r.reason });
      }
    } else if (r.env && r.device.platform === "apns") {
      await learnEnv(sql, token, r.env);
      for (const d of known?.devices.get(userId) ?? []) {
        if (d.token === token && d.device.platform === "apns") {
          d.env = r.env;
          d.device = { ...d.device, env: r.env };
        }
      }
    }
  }
  return removed;
}

/** Tells `observe` when any answer says our side is wrong, even if another device took the push. */
export function reportConfig(results: readonly Result[], userId: string, rows: string[], emit: Emit): void {
  const wrong = results.filter(ourSide);
  if (wrong.length > 0) emit({ kind: "config", at: Date.now(), userId, rows, results: wrong });
}

// MARK: Tick

export interface FlushOptions {
  sql: Sql;
  push: Push;
  render: (group: Group) => Message | null | undefined | Promise<Message | null | undefined>;
  quietUntil?: (userId: string, now: Date) => Date | null | undefined | Promise<Date | null | undefined>;
  debounceMs: number;
  maxDebounceMs: number;
  maxAttempts: number;
  batch: number;
  /** How long after it starts the tick still starts a group: the rest go back, untried, for the next tick. */
  budgetMs: number;
}

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Sends what is due at `now`: one tick of the outbox. */
export async function flush(o: FlushOptions, now: Date, emit: Emit): Promise<TickSummary> {
  const { sql } = o;
  const at = now.getTime();
  const started = Date.now();
  const summary: TickSummary = { claimed: 0, sent: 0, retried: 0, failed: 0, expired: 0, deferred: 0, devicesRemoved: 0 };

  await sql.run(`delete from {outbox} where sent_at is not null and sent_at < ?`, [at - KEEP_MS]);
  summary.expired = (
    await sql.run(
      `update {outbox} set sent_at = ?, last_error = ?
       where sent_at is null and expires_at <= ? and (claimed_at is null or claimed_at <= ?)`,
      [at, "expired", at, at - LEASE_MS],
    )
  ).changes;

  const rows = await claim(sql, at, o);
  summary.claimed = rows.length;
  if (rows.length === 0) return summary;

  const groups = groupRows(rows);
  const known = { gone: new Set<string>(), devices: await enabledDevices(sql, groups.map((g) => g.userId)) };
  const quiet = new Map<string, Promise<Date | null | undefined>>();

  /** Writes how a group went, on its rows (only while they are still this tick's: a lease another tick took over is theirs). */
  const finish = async (ids: readonly string[], set: string, values: readonly unknown[]) => {
    await sql.batch(
      chunks(ids).map((part) => [`update {outbox} set ${set} where id in (${marks(part.length)}) and claimed_at = ?`, [...values, ...part, at]] as const),
    );
  };

  async function one(group: Omit<Group, "locale">): Promise<void> {
    const ids = group.rows.map((r) => r.id);
    const tries = Math.max(...group.rows.map((r) => r.attempts));
    const expires = Math.min(...group.rows.map((r) => r.expiresAt));

    const giveUp = async (reason: string) => {
      await finish(ids, "sent_at = ?, last_error = ?", [at, reason]);
      summary.failed += ids.length;
      emit({ kind: "failed", at, userId: group.userId, rows: ids, reason });
    };
    const later = async (reason: string, retryAfter = 0) => {
      const wait = Math.max(Math.min(2 ** tries * 60_000, MAX_BACKOFF_MS), retryAfter * 1000);
      if (tries >= o.maxAttempts || at + wait >= expires) return giveUp(reason);
      await finish(ids, "claimed_at = null, send_after = ?, last_error = ?", [at + wait, reason]);
      summary.retried += ids.length;
      emit({ kind: "retry", at, userId: group.userId, rows: ids, reason, sendAfter: at + wait });
    };

    // Taken again and again by ticks that died before writing anything down: something in it kills them.
    if (group.rows.every((r) => r.attempts > o.maxAttempts)) return giveUp("too many attempts");

    // The platforms the group's rows are for: all of them when any row is for all.
    const only = group.rows.some((r) => r.platforms === null) ? null : new Set(group.rows.flatMap((r) => r.platforms ?? []));
    const devices = (known.devices.get(group.userId) ?? []).filter((d) => !known.gone.has(d.token) && (only === null || only.has(d.platform)));
    let until: Date | null | undefined = null;
    const messages: [StoredDevice[], Message][] = [];
    try {
      if (o.quietUntil) {
        if (!quiet.has(group.userId)) quiet.set(group.userId, Promise.resolve(o.quietUntil(group.userId, now)));
        until = await quiet.get(group.userId)!;
      }
      if (!(until instanceof Date && until.getTime() > at)) {
        const byLocale = new Map<string | null, StoredDevice[]>();
        for (const d of devices) byLocale.set(d.locale, [...(byLocale.get(d.locale) ?? []), d]);
        for (const [locale, mine] of byLocale) {
          const message = await o.render({ ...group, locale });
          if (!message || typeof message !== "object") continue;
          // The push lives as long as its rows do, unless the message says otherwise.
          messages.push([mine, message.expiresAt === undefined ? { ...message, expiresAt: expires } : message]);
        }
      }
    } catch (e) {
      // `quietUntil` or `render` threw: most likely what they read (the database, the user's settings) didn't
      // answer. Nothing was sent, so the rows wait and try again; a bug that throws every time runs out of tries.
      return later(`hook: ${describe(e)}`);
    }

    if (until instanceof Date && until.getTime() > at) {
      // Not a try: the attempt the claim counted is handed back.
      await finish(ids, "claimed_at = null, attempts = attempts - 1, send_after = ?", [until.getTime()]);
      summary.deferred += ids.length;
      return;
    }
    if (devices.length > 0 && messages.length === 0) {
      await finish(ids, "sent_at = ?, last_error = ?", [at, "nothing-to-send"]);
      summary.sent += ids.length;
      return;
    }

    const results: Result[] = [];
    for (const [mine, message] of messages) {
      try {
        results.push(...(await o.push.send(mine.map((d) => d.device), message)));
      } catch (e) {
        // `createPush` never throws; a `Push` of the app's own might.
        results.push(...mine.map((d) => failure(d.device, e)));
      }
    }

    // Awaited first, added after: `+= await` reads the count before the await, and the groups running meanwhile
    // would have their removals written over.
    const removed = await keepAnswers(sql, group.userId, results, emit, known);
    summary.devicesRemoved += removed;
    reportConfig(results, group.userId, ids, emit);
    const result = outcome(results);
    switch (result.kind) {
      case "sent":
        await finish(ids, "sent_at = ?, last_error = ?", [at, result.note]);
        summary.sent += ids.length;
        return;
      case "retry":
        return later(result.reason, result.retryAfter);
      case "failed":
        return giveUp(result.reason);
    }
  }

  /**
   * Out of time: a group not started goes back as it was, its attempt handed back, so slow devices (a push service
   * that answers at its timeout, every time) never take a whole tick past what the platform allows, nor spend the
   * tries of the groups behind them on ticks that die.
   */
  const putBack = async (group: Omit<Group, "locale">) => {
    const ids = group.rows.map((r) => r.id);
    await finish(ids, "claimed_at = null, attempts = attempts - 1", []);
    summary.deferred += ids.length;
  };

  // A group that fails to write down how it went stays leased, and goes again once the lease is up. The others
  // carry on; the first such error is the tick's, once they are done.
  let error: unknown = null;
  await pool(groups, GROUPS_AT_ONCE, (g) =>
    (Date.now() - started >= o.budgetMs ? putBack(g) : one(g)).catch((e: unknown) => {
      error ??= e;
    }),
  );
  if (error) throw error;
  return summary;
}
