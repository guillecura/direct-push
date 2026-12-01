/**
 * The device registry: who has which devices, and what each one is.
 *
 * A device is its token (an APNs or FCM token, a browser's endpoint), and a token
 * belongs to one user at a time. Registering is an upsert on the token, in one
 * statement, so a phone that signs out of one account and into another moves over
 * at once instead of staying on both (two statements, delete then insert, leave a
 * race that can put it on both).
 *
 * `enabled` is the device's own switch ("notifications on this device"): the same
 * user registering again, which apps do on every launch, never touches it; a token
 * that moves to another user starts on, since the switch was the other person's.
 */

import { isApnsToken } from "../index.ts";
import type { ApnsEnv, Device, Platform } from "../message.ts";
import { fromB64url } from "../senders/base64.ts";
import { PUSH_SERVICES, isPushService } from "../senders/webpush.ts";
import { chunks, marks, num, type Sql } from "./sql.ts";

/** What else a registration says about the device. */
export interface DeviceMeta {
  /** The device's language (`es`, `pt-BR`), for `render`; null or missing keeps what was there. */
  locale?: string | null;
  /** The device's own switch; missing keeps it (or turns a token new to this user on). */
  enabled?: boolean;
}

/** A device as the registry keeps it. */
export interface StoredDevice {
  id: string;
  userId: string;
  platform: Platform;
  /** The APNs or FCM token, or the browser's endpoint. */
  token: string;
  /** APNs: the environment the token belongs to, once known. */
  env: ApnsEnv | null;
  locale: string | null;
  enabled: boolean;
  createdAt: number;
  /** When it last registered: a "gone" from APNs dated before this doesn't remove it. */
  updatedAt: number;
  /** The device as the senders take it. */
  device: Device;
}

/** A registration that can't be a device; its message says why, for a 400. */
export class DeviceError extends Error {
  override name = "DeviceError";
}

export interface DeviceRow {
  id: string;
  user_id: string;
  platform: string;
  token: string;
  p256dh: string | null;
  auth: string | null;
  apns_env: string | null;
  locale: string | null;
  enabled: unknown;
  created_at: unknown;
  updated_at: unknown;
}

export function readDevice(r: DeviceRow): StoredDevice {
  const platform = r.platform as Platform;
  const env = r.apns_env === "production" || r.apns_env === "sandbox" ? r.apns_env : null;
  const device: Device =
    platform === "web"
      ? { platform: "web", endpoint: r.token, p256dh: r.p256dh ?? "", auth: r.auth ?? "" }
      : platform === "apns"
        ? { platform: "apns", token: r.token, env }
        : { platform: "fcm", token: r.token };
  return {
    id: r.id,
    userId: r.user_id,
    platform,
    token: r.token,
    env,
    locale: r.locale,
    enabled: num(r.enabled) === 1,
    createdAt: num(r.created_at),
    updatedAt: num(r.updated_at),
    device,
  };
}

/** A token as it is kept: APNs tokens in lower case, as iOS writes them, so one device can't be kept twice. */
export function normalToken(token: string): string {
  const t = token.trim();
  return isApnsToken(t) ? t.toLowerCase() : t;
}

const LOCALE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8})*$/;

/** A language tag, or null for anything else (a bad one is dropped, not refused: the device still gets pushes). */
export function readLocale(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length <= 35 && LOCALE.test(t) ? t : null;
}

const bytes = (text: string): number => {
  try {
    return fromB64url(text).length;
  } catch {
    return -1;
  }
};

/**
 * Where a browser's push service is. The server sends a POST to whatever endpoint a client registers, so only an
 * https address on one of the browsers' push services (`PUSH_SERVICES`, or the server's `pushServices`) is taken: no
 * plain http, no credentials, no other port, no IP address and no local name (nor one written with a trailing dot).
 * A host anyone can run would have the server send to it, and read what it answers, as often as they liked. Even so
 * the sender never follows a redirect, and `/devices/test` says no more of a failure than its kind.
 */
function pushEndpoint(v: unknown, services: readonly string[]): string | null {
  if (typeof v !== "string" || v.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return null;
  // `localhost.` is localhost: a name that ends in a dot is the same name, fully qualified.
  if (host.endsWith(".")) return null;
  if (!host.includes(".") || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return null;
  return isPushService(url, services) ? v : null;
}

/**
 * The device a client sent, checked: `{ platform: "apns", token, env? }`, `{ platform: "fcm", token }` or
 * `{ platform: "web", endpoint, p256dh, auth }` (a browser's `subscription.toJSON()`, `{ endpoint, keys }`, too), its
 * endpoint on one of `pushServices`.
 */
export function readDeviceInput(input: unknown, pushServices: readonly string[] = PUSH_SERVICES): Device {
  if (typeof input !== "object" || input === null) throw new DeviceError("a device is an object");
  const o = input as Record<string, unknown>;
  const keys = (typeof o.keys === "object" && o.keys !== null ? o.keys : {}) as Record<string, unknown>;
  const platform = o.platform ?? (typeof o.endpoint === "string" ? "web" : undefined);

  if (platform === "apns") {
    const token = typeof o.token === "string" ? o.token.trim() : "";
    if (!isApnsToken(token)) throw new DeviceError("an APNs token is the device token in hex");
    const env = o.env ?? null;
    if (env !== null && env !== "production" && env !== "sandbox" && env !== "development") {
      throw new DeviceError("env is production, sandbox or null");
    }
    // Apple's entitlement says `development` where its hosts say sandbox.
    return { platform: "apns", token: token.toLowerCase(), env: env === null ? null : env === "production" ? "production" : "sandbox" };
  }
  if (platform === "fcm") {
    const token = typeof o.token === "string" ? o.token.trim() : "";
    if (token.length < 8 || token.length > 4096 || /\s/.test(token)) throw new DeviceError("an FCM token is the registration token");
    return { platform: "fcm", token };
  }
  if (platform === "web") {
    const endpoint = pushEndpoint(o.endpoint, pushServices);
    if (!endpoint) throw new DeviceError("a web device's endpoint is the https address of a browser's push service");
    const p256dh = typeof o.p256dh === "string" ? o.p256dh : typeof keys.p256dh === "string" ? keys.p256dh : "";
    const auth = typeof o.auth === "string" ? o.auth : typeof keys.auth === "string" ? keys.auth : "";
    // Checked here, once: a key that can't be read makes every send to it fail, and used to stay forever.
    if (bytes(p256dh) !== 65 || fromB64url(p256dh)[0] !== 4) throw new DeviceError("p256dh is the subscription's P-256 public key");
    if (bytes(auth) !== 16) throw new DeviceError("auth is the subscription's 16-byte secret");
    return { platform: "web", endpoint, p256dh: p256dh.trim(), auth: auth.trim() };
  }
  throw new DeviceError("platform is apns, fcm or web");
}

/** How a registration is checked and kept. */
export interface RegisterOptions {
  /** The hosts a browser's endpoint may be on: `PUSH_SERVICES` unless given. */
  pushServices?: readonly string[];
  /** How many devices a user keeps: the ones registered most recently (20 unless given). */
  maxDevices?: number;
}

/** A user's devices, at most: phones, tablets and browsers, with room for the stale tokens a reinstall leaves. */
export const MAX_DEVICES = 20;

export async function register(
  sql: Sql,
  userId: string,
  input: Device,
  meta: DeviceMeta = {},
  now = Date.now(),
  o: RegisterOptions = {},
): Promise<StoredDevice> {
  if (typeof userId !== "string" || userId === "") throw new DeviceError("a device belongs to a user");
  const device = readDeviceInput(input, o.pushServices);
  const token = device.platform === "web" ? device.endpoint : device.token;
  const web = device.platform === "web" ? device : null;
  const env = device.platform === "apns" ? (device.env ?? null) : null;
  const enabled = meta.enabled === undefined ? null : meta.enabled ? 1 : 0;
  const [row] = await sql.all<DeviceRow>(
    `insert into {devices} (id, user_id, platform, token, p256dh, auth, apns_env, locale, enabled, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?, ?, ?, coalesce(?, 1), ?, ?)
     on conflict (token) do update set
       enabled = coalesce(?, case when {devices}.user_id = excluded.user_id then {devices}.enabled else 1 end),
       user_id = excluded.user_id,
       platform = excluded.platform,
       p256dh = excluded.p256dh,
       auth = excluded.auth,
       apns_env = coalesce(excluded.apns_env, {devices}.apns_env),
       locale = coalesce(excluded.locale, {devices}.locale),
       updated_at = excluded.updated_at
     returning *`,
    [crypto.randomUUID(), userId, device.platform, token, web?.p256dh, web?.auth, env, readLocale(meta.locale), enabled, now, now, enabled],
  );
  // One account can't fill the table, nor make each of its pushes a thousand requests: past the limit, the devices
  // registered longest ago go (an app registers on every launch, so those are the ones nobody uses).
  await sql.run(
    `delete from {devices} where user_id = ? and id <> ? and id not in (
       select id from {devices} where user_id = ? order by updated_at desc, id desc limit ?
     )`,
    [userId, row!.id, userId, o.maxDevices ?? MAX_DEVICES],
  );
  return readDevice(row!);
}

/** How a device is forgotten. */
export interface UnregisterOptions {
  /**
   * Only while it is switched on: what a client withdrawing its token because notifications were turned off in the
   * system's settings sends. A device the person switched off in the app keeps its row, so turning notifications
   * back on registers it again still off, as they left it. A sign-out forgets it either way.
   */
  onlyEnabled?: boolean;
}

/** Forgets a device; with `userId`, only if it is that user's. True when there was one. */
export async function unregister(sql: Sql, token: string, userId?: string, o: UnregisterOptions = {}): Promise<boolean> {
  const t = normalToken(String(token ?? ""));
  if (!t) return false;
  const where = ["token = ?", ...(userId === undefined ? [] : ["user_id = ?"]), ...(o.onlyEnabled ? ["enabled = 1"] : [])];
  const { changes } = await sql.run(`delete from {devices} where ${where.join(" and ")}`, userId === undefined ? [t] : [t, userId]);
  return changes > 0;
}

/** A user's devices, switched off ones too, oldest first. */
export async function devicesOf(sql: Sql, userId: string): Promise<StoredDevice[]> {
  const rows = await sql.all<DeviceRow>(`select * from {devices} where user_id = ? order by created_at, id`, [userId]);
  return rows.map(readDevice);
}

/** One device by its token, whoever's it is. */
export async function deviceByToken(sql: Sql, token: string): Promise<StoredDevice | null> {
  const [row] = await sql.all<DeviceRow>(`select * from {devices} where token = ?`, [normalToken(token)]);
  return row ? readDevice(row) : null;
}

/** The devices that are on, of each of these users. */
export async function enabledDevices(sql: Sql, userIds: readonly string[]): Promise<Map<string, StoredDevice[]>> {
  const out = new Map<string, StoredDevice[]>();
  for (const ids of chunks([...new Set(userIds)])) {
    const rows = await sql.all<DeviceRow>(
      `select * from {devices} where enabled = 1 and user_id in (${marks(ids.length)}) order by created_at, id`,
      ids,
    );
    for (const r of rows) {
      const d = readDevice(r);
      out.set(d.userId, [...(out.get(d.userId) ?? []), d]);
    }
  }
  return out;
}

/**
 * Removes a device a service called gone. With `invalidSince` (APNs' 410 says when the token stopped being valid),
 * only if it hasn't registered since: an app reinstalled and registered again in between has the token back.
 */
export async function removeGone(sql: Sql, token: string, invalidSince?: number): Promise<boolean> {
  const { changes } = await sql.run(`delete from {devices} where token = ? and updated_at < ?`, [
    token,
    invalidSince ?? Number.MAX_SAFE_INTEGER,
  ]);
  return changes > 0;
}

/** Keeps the environment APNs said a token belongs to. Not a registration, so `updated_at` stays. */
export async function learnEnv(sql: Sql, token: string, env: ApnsEnv): Promise<void> {
  await sql.run(`update {devices} set apns_env = ? where token = ? and platform = 'apns'`, [env, token]);
}
