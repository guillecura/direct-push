/**
 * The vocabulary: a device, a message, a result; and what one message becomes for each service.
 *
 * One `Message` is written once and goes to every kind of device. The builders here are the whole mapping, kept
 * apart from the senders so it can be read (and tested) without a network: `apnsRequest` is the JSON payload and the
 * `apns-*` headers, `fcmMessage` the FCM HTTP v1 `message`, `webPayload` and `webHeaders` the JSON the service worker
 * reads and the Web Push headers. The routing data is the app's: on APNs it sits at the top level next to `aps`, as
 * iOS apps read it; on FCM it is the `data` map, strings only; on the web it is the payload's `data`.
 */

import { utf8 } from "./senders/base64.ts";

export type Platform = "apns" | "fcm" | "web";

export type ApnsEnv = "production" | "sandbox";

export type ApnsPushType =
  | "alert"
  | "background"
  | "liveactivity"
  | "voip"
  | "complication"
  | "fileprovider"
  | "mdm"
  | "location";

/**
 * Where a push goes. An APNs token's environment can be left unknown (`env` null or missing): the sender learns it
 * and the result says which one took it, so the server stores it. Apps should prefer that to a guess from the build
 * configuration: a Release build signed for development has a sandbox token, and a wrong guess used to get valid
 * tokens deleted.
 */
export type Device =
  | { platform: "apns"; token: string; env?: ApnsEnv | null }
  | { platform: "fcm"; token: string }
  | { platform: "web"; endpoint: string; p256dh: string; auth: string };

export interface Message {
  title?: string;
  subtitle?: string;
  body?: string;
  /**
   * The app's routing data. APNs: top-level keys next to `aps` (an `aps` key in it is dropped, so it can never
   * replace the real one). FCM: the `data` map, with every value a string (others are written as JSON). Web: the
   * payload's `data`. Null and undefined values are left out everywhere.
   */
  data?: Record<string, unknown>;
  /** The sound, `"default"` unless given; null is a quiet alert. */
  sound?: string | null;
  /** The app icon's badge (APNs `badge`, FCM `notification_count`, the web payload's `appBadge`). */
  badge?: number;
  /** APNs `thread-id`, how Notification Center groups. FCM's `tag` is deliberately not set from it: a tag replaces. */
  threadId?: string;
  /**
   * A newer push with the same id replaces the older: `apns-collapse-id`, FCM's `collapse_key` (one still waiting
   * for an offline phone) and the Android notification's `tag` (one already shown), Web Push's `Topic` and the
   * notification's tag.
   */
  collapseId?: string;
  /** The Android notification channel. */
  channelId?: string;
  /** The APNs category, for actions. */
  category?: string;
  /** An image URL: FCM's Android image, the web notification's image; on APNs `mutable-content` and `image` next to `aps`, for a service extension to fetch. */
  image?: string;
  /** Web: the page a tap opens (the payload's `url`, and `data.url`, which the notification keeps). */
  url?: string;
  /** `high` (default): apns-priority 10, FCM HIGH, Urgency high. `normal`: 5, NORMAL, normal. */
  priority?: "high" | "normal";
  /**
   * When the push stops being worth delivering, a Date or milliseconds since 1970: `apns-expiration`, FCM
   * `android.ttl`, Web Push `TTL`. A day from now when not given; one already past is delivered now or never.
   */
  expiresAt?: Date | number;
  /**
   * Wakes the app and shows nothing. APNs: a background push (`content-available`, push type `background`,
   * priority 5, as Apple requires). FCM: a data-only message. Web: skipped (`reason: "silent-not-supported"`), as
   * browsers take no push that shows nothing.
   */
  silent?: boolean;
  /** Raw APNs: the push type (Live Activities, VoIP, …), the topic, `aps` keys and headers, merged last. */
  apns?: {
    pushType?: ApnsPushType;
    topic?: string;
    aps?: Record<string, unknown>;
    headers?: Record<string, string>;
    /**
     * The whole body, sent as it is: no `aps` is built and `data`, `image` and `aps` above are left out. For pushes
     * whose body isn't a notification's, like a Wallet pass update (`{}` to the pass type id, given as `topic`).
     */
    payload?: Record<string, unknown>;
  };
  /** Raw FCM: merged into the message's `android` block and its `data`. */
  fcm?: { android?: Record<string, unknown>; data?: Record<string, string> };
  /** Web: the notification's tag (else `collapseId`), icon, badge image, TTL in seconds, and the rest of its options. */
  web?: {
    tag?: string;
    icon?: string;
    badge?: string;
    ttl?: number;
    requireInteraction?: boolean;
    actions?: unknown[];
  };
}

/** What happened to one device. */
export interface Result {
  device: Device;
  ok: boolean;
  /** The HTTP status; 0 when nothing came back (network, timeout) or it was never asked (a key that won't load); -1 when skipped. */
  status: number;
  /** APNs' `reason`, FCM's error code and message, the push service's text. */
  reason?: string;
  /** The device is gone: delete it (when given, only if it was not registered again after `invalidSince`). */
  dead: boolean;
  /** Worth trying again later (429, 5xx, network, timeout), not before `retryAfter`. */
  retryable: boolean;
  /** Our side is wrong (a key, the topic, the sender id, VAPID): alert someone, and never delete devices for it. */
  config: boolean;
  /** Not sent: the platform isn't configured, the message can't go to it, or a browser's endpoint isn't on a push service. */
  skipped?: boolean;
  /** APNs: the environment the token belongs to, when it was unknown or differs from `device.env`: store it. */
  env?: ApnsEnv;
  /** APNs 410: when the token stopped being valid (ms since 1970). */
  invalidSince?: number;
  /** Seconds to wait, from Retry-After. */
  retryAfter?: number;
  /** apns-id, FCM's message name, the push service's Location. */
  id?: string;
}

export interface Sender {
  platform: Platform;
  /**
   * What the sender's answers are about, for `createPush`'s breaker: the configuration a "this token isn't ours"
   * answer would blame (APNs' team and topic, FCM's project, the VAPID key), as a short hash. The built-in senders set
   * it; one of an app's own may leave it out, and is then only trusted for as long as its `createPush` lives.
   */
  readonly id?: string;
  /** Never throws: whatever happens is in the result. */
  send(device: Device, message: Message): Promise<Result>;
}

/** What identifies a device in storage: the token, or a browser's endpoint. */
export function deviceToken(device: Device): string {
  return device.platform === "web" ? device.endpoint : device.token;
}

// MARK: Lifetime

const DAY = 24 * 60 * 60;
/** FCM keeps a message four weeks at most and refuses a longer TTL. */
const FCM_MAX_TTL = 28 * DAY;

/**
 * How long a message lives, in seconds from `now`, and the instant it ends in UNIX seconds (0 once it is over: APNs
 * reads `apns-expiration: 0` as "now or never", which is what a TTL of 0 means to the other two).
 */
export function lifetime(message: Message, now = Date.now()): { ttl: number; until: number } {
  if (message.expiresAt === undefined) return { ttl: DAY, until: Math.floor(now / 1000) + DAY };
  const at = message.expiresAt instanceof Date ? message.expiresAt.getTime() : message.expiresAt;
  if (!Number.isFinite(at)) return { ttl: DAY, until: Math.floor(now / 1000) + DAY };
  const ttl = Math.max(0, Math.floor((at - now) / 1000));
  return { ttl, until: ttl > 0 ? Math.floor(at / 1000) : 0 };
}

// MARK: APNs

/** Apple's limits: 4 KB for every push, 5 KB for VoIP. */
export const APNS_MAX_PAYLOAD = 4096;
export const APNS_MAX_VOIP_PAYLOAD = 5120;

/** The topic each push type goes to, from the app's bundle id (Apple's documented suffixes). */
const TOPIC_SUFFIX: Partial<Record<ApnsPushType, string>> = {
  liveactivity: ".push-type.liveactivity",
  voip: ".voip",
  complication: ".complication",
  fileprovider: ".pushkit.fileprovider",
  location: ".location-query",
};

export interface ApnsRequest {
  pushType: ApnsPushType;
  topic: string;
  payload: Record<string, unknown>;
  /** The JSON body, as sent. */
  body: string;
  /** Every header but `authorization`, which the sender signs. */
  headers: Record<string, string>;
  /** The largest body APNs takes for this push type. */
  limit: number;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One message for APNs: its payload and headers, for the app whose bundle id is `topic`. */
export function apnsRequest(message: Message, topic: string, now = Date.now()): ApnsRequest {
  const pushType = message.apns?.pushType ?? (message.silent ? "background" : "alert");
  const background = message.silent === true || pushType === "background";

  const aps: Record<string, unknown> = {};
  if (background) {
    aps["content-available"] = 1;
  } else {
    const alert = defined({ title: message.title, subtitle: message.subtitle, body: message.body });
    if (Object.keys(alert).length > 0) aps.alert = alert;
    if (pushType === "alert") {
      if (message.sound !== null) aps.sound = message.sound ?? "default";
      if (message.badge !== undefined) aps.badge = message.badge;
      if (message.threadId) aps["thread-id"] = message.threadId;
      if (message.category) aps.category = message.category;
      if (message.image) aps["mutable-content"] = 1;
    }
  }

  // The app's data sits next to `aps`; one of its own called `aps` would replace the real one, so it never goes.
  const { aps: _dropped, ...data } = compact(message.data);
  const raw = message.apns?.payload;
  const payload: Record<string, unknown> = isPlainObject(raw)
    ? raw
    : {
        aps: merge(aps, message.apns?.aps),
        ...data,
        ...(message.image && pushType === "alert" && !background ? { image: message.image } : {}),
      };

  const sentTo = message.apns?.topic ?? topic + (TOPIC_SUFFIX[pushType] ?? "");
  // Apple requires 5 for a background push; an alert is 10 unless it was asked to wait.
  const priority = background || message.priority === "normal" ? 5 : 10;
  const headers: Record<string, string> = {
    "apns-topic": sentTo,
    "apns-push-type": pushType,
    "apns-priority": String(priority),
    // Always set: how long APNs keeps a push for a phone that is offline is the message's to say, not a default's.
    "apns-expiration": String(lifetime(message, now).until),
    "content-type": "application/json",
  };
  if (message.collapseId) headers["apns-collapse-id"] = apnsCollapseId(message.collapseId);
  Object.assign(headers, lowerKeys(message.apns?.headers));

  return {
    pushType,
    topic: sentTo,
    payload,
    body: JSON.stringify(payload),
    headers,
    limit: pushType === "voip" ? APNS_MAX_VOIP_PAYLOAD : APNS_MAX_PAYLOAD,
  };
}

/** `apns-collapse-id` takes 64 bytes at most: a longer id is replaced by a hash of it, the same every time. */
export function apnsCollapseId(id: string): string {
  return utf8(id).length <= 64 ? id : `h${hash(id)}`;
}

// MARK: FCM

/** FCM's limit for what a message carries (its data and notification). */
export const FCM_MAX_PAYLOAD = 4096;

export interface FcmMessage {
  token: string;
  notification?: { title?: string; body?: string };
  data?: Record<string, string>;
  android: Record<string, unknown>;
}

/** FCM's data map takes strings only: other values go as JSON, null and undefined are left out. */
export function fcmData(data: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(data ?? {})) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

/**
 * The FCM HTTP v1 `message` for one device: a notification message the system shows when the app is in the
 * background (with `data` for routing a tap), or, silent, a data-only one the app's service gets and nothing shows.
 */
export function fcmMessage(token: string, message: Message, now = Date.now()): FcmMessage {
  const data = { ...fcmData(message.data), ...message.fcm?.data };
  const shown = !message.silent && Boolean(message.title || message.body || message.image);

  const android: Record<string, unknown> = {
    // HIGH by default, silent too: a data message at normal priority waits for a phone in Doze to wake.
    priority: message.priority === "normal" ? "NORMAL" : "HIGH",
    ttl: `${Math.min(lifetime(message, now).ttl, FCM_MAX_TTL)}s`,
  };
  if (message.collapseId) android.collapse_key = message.collapseId;
  if (shown) {
    android.notification = defined({
      sound: message.sound === null ? undefined : (message.sound ?? "default"),
      channel_id: message.channelId,
      image: message.image,
      notification_count: message.badge,
      // `collapse_key` only replaces a message FCM still holds for an offline phone; the one already in the tray is
      // replaced by its tag. (`threadId` stays out of it: a tag replaces, it doesn't group.)
      tag: message.collapseId,
    });
  }

  const out: FcmMessage = { token, android: merge(android, message.fcm?.android) };
  if (shown) out.notification = defined({ title: message.title, body: message.body });
  if (Object.keys(data).length > 0) out.data = data;
  return out;
}

/** The bytes FCM counts against its limit: the data's keys and values and the notification's text. */
export function fcmPayloadSize(m: FcmMessage): number {
  let n = 0;
  for (const [k, v] of Object.entries(m.data ?? {})) n += utf8(k).length + utf8(v).length;
  for (const v of Object.values(m.notification ?? {})) n += utf8(String(v)).length;
  return n;
}

// MARK: Web Push

/** What the service worker gets (`direct-push/sw` reads it): the notification's text and options, and the app's data. */
export interface WebPayload {
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
  url?: string;
  tag?: string;
  icon?: string;
  badge?: string;
  image?: string;
  appBadge?: number;
  silent?: boolean;
  requireInteraction?: boolean;
  actions?: unknown[];
}

export function webPayload(message: Message): WebPayload {
  // The url goes in `data` too: the notification keeps its data, and that is all a tap handler has.
  const data = { ...compact(message.data), ...(message.url ? { url: message.url } : {}) };
  return defined({
    title: message.title,
    body: message.body,
    data: Object.keys(data).length > 0 ? data : undefined,
    url: message.url,
    tag: message.web?.tag ?? message.collapseId,
    icon: message.web?.icon,
    badge: message.web?.badge,
    image: message.image,
    appBadge: message.badge,
    silent: message.sound === null ? true : undefined,
    requireInteraction: message.web?.requireInteraction,
    actions: message.web?.actions,
  });
}

/** RFC 8030's headers: how long the push service keeps it, how urgent it is, and which pending one it replaces. */
export function webHeaders(message: Message, now = Date.now()): Record<string, string> {
  const given = message.web?.ttl;
  const ttl = typeof given === "number" && Number.isFinite(given) ? Math.max(0, Math.floor(given)) : lifetime(message, now).ttl;
  const headers: Record<string, string> = {
    ttl: String(ttl),
    urgency: message.priority === "normal" ? "normal" : "high",
  };
  if (message.collapseId) headers.topic = webTopic(message.collapseId);
  return headers;
}

/** A `Topic` is at most 32 characters of base64url's alphabet: another id is replaced by a hash of it. */
export function webTopic(id: string): string {
  return /^[A-Za-z0-9_-]{1,32}$/.test(id) ? id : `h${hash(id)}`;
}

// MARK: Results

/** A setting that can't work: a key that won't load, an account that won't sign. Its results are `config`. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

/** A result with everything it doesn't say set to false. */
export function answer(device: Device, fields: Partial<Result> & { status: number }): Result {
  return { device, ok: false, dead: false, retryable: false, config: false, ...fields };
}

export function skipped(device: Device, reason: string): Result {
  return answer(device, { status: -1, reason, skipped: true });
}

/**
 * A send that threw before any answer: a key that won't load is our side (`config`); anything else is the network
 * or a timeout, worth trying again.
 */
export function failure(device: Device, error: unknown): Result {
  if (error instanceof ConfigError) return answer(device, { status: 0, reason: error.message, config: true });
  return answer(device, { status: 0, reason: describe(error), retryable: true });
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return `timeout: ${error.message}`;
    const cause = (error as { cause?: unknown }).cause;
    const why = cause instanceof Error ? ((cause as { code?: string }).code ?? cause.message) : undefined;
    return `network: ${error.message}${why ? ` (${why})` : ""}`;
  }
  return `network: ${String(error)}`;
}

/** Retry-After, in seconds or as a date. */
export function retryAfter(header: string | null | undefined, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, Math.ceil((at - now) / 1000));
}

/** The body as JSON, or null when it isn't. */
export async function readJson(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  try {
    return text ? (JSON.parse(text) as unknown) : null;
  } catch {
    return null;
  }
}

// MARK: Helpers

/** The object without its undefined values, so they neither print as nulls nor count against a limit. */
function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

function compact(data: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data ?? {})) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

function lowerKeys(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) out[k.toLowerCase()] = v;
  return out;
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `extra` over `base`, objects merged key by key and anything else replaced: an override can change one key deep down. */
export function merge(base: Record<string, unknown>, extra: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!extra) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    const was = out[k];
    out[k] = isPlain(was) && isPlain(v) ? merge(was, v) : v;
  }
  return out;
}

/** FNV-1a, 64 bits, as 16 hex digits: a short id that stands for a long one, the same on every run. */
export function hash(text: string): string {
  let h = 0xcbf29ce484222325n;
  for (const b of utf8(text)) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}
