/**
 * Web Push, with WebCrypto and no package: each browser's push service (Chrome's FCM, Firefox's autopush, Apple's
 * web.push.apple.com) takes a message encrypted for one subscription (RFC 8291, aes128gcm per RFC 8188) on a request
 * signed for its origin (RFC 8292, VAPID: an ES256 JWT and the public key the browser subscribed with).
 *
 * Every message gets a fresh ECDH key and salt; the one record it fits in is at most 4096 bytes, so the JSON is at
 * most 3993 (4096, less the 86-byte header and the 17 bytes of tag and delimiter): the size every push service
 * promises to take.
 *
 * What an answer means: 404 and 410, the subscription is gone (dead). A 403 that says the subscription was made with
 * another VAPID key (Apple's `VapidPkHashMismatch`, FCM's "does not correspond to the sender ID") is dead too, but
 * `createPush` believes it only once that push service has taken a push with this key, and holds back when most say
 * so at once: then ours is what changed. Any other 403 is our side: Apple answers 403 for a JWT it refuses
 * (`BadJwtToken`, `BadVapidPublicKey`, `BadAuthorizationHeader`), and a subscription is not to be deleted for our
 * mistake. 429 and 5xx, again later. 400 and 401, our side. A subscription whose keys can't be used is dead: the
 * browser will never read it. A redirect is never followed: push services don't redirect, and an endpoint that does
 * is pointing the server somewhere else.
 *
 * Whoever registers a subscription picks its endpoint, so only the browsers' push services are sent to (an endpoint
 * on any other host is `skipped`), and of an answer only its first few kilobytes are read: a host that answered with
 * an endless body, or a small one that unpacks to gigabytes, would otherwise fill the memory of whatever sends.
 */

import {
  ConfigError,
  answer,
  failure,
  hash,
  retryAfter,
  skipped,
  webHeaders,
  webPayload,
  type Device,
  type Message,
  type Result,
  type Sender,
} from "../message.ts";
import { b64url, concat, fromB64url, utf8, type Bytes } from "./base64.ts";
import { singleFlight, type Cached } from "./jwt.ts";

export interface VapidKeys {
  /** The uncompressed P-256 point (65 bytes), base64url: what the browser subscribes with. */
  publicKey: string;
  /** Its 32 raw bytes, base64url (`npx direct-push vapid-keys`, or web-push's own). */
  privateKey: string;
  /** A contact for the push services: `mailto:…` or an https URL. */
  subject: string;
}

export interface WebPushOptions {
  vapid: VapidKeys;
  fetch?: typeof fetch;
  /** Per request, 15 s unless given. */
  timeoutMs?: number;
  /**
   * The hosts an endpoint may be on (`*.example.com` is any name under it): `PUSH_SERVICES` unless given, and
   * `[...PUSH_SERVICES, "push.example.com"]` adds one. An endpoint anywhere else is never sent to.
   */
  pushServices?: readonly string[];
}

/**
 * The browsers' push services: Chrome, Opera and Samsung Internet (FCM), Firefox (Mozilla's autopush), Safari
 * (Apple's), Edge on Windows (WNS).
 */
export const PUSH_SERVICES: readonly string[] = ["fcm.googleapis.com", "*.push.services.mozilla.com", "*.push.apple.com", "*.notify.windows.com"];

/** Whether an endpoint's host is one of `services` (`*.example.com`: a name under example.com, not itself). */
export function isPushService(endpoint: string | URL, services: readonly string[] = PUSH_SERVICES): boolean {
  let host: string;
  try {
    host = (endpoint instanceof URL ? endpoint : new URL(endpoint)).hostname.toLowerCase();
  } catch {
    return false;
  }
  return services.some((service) => {
    const s = service.trim().toLowerCase();
    return s.startsWith("*.") ? host.length > s.length - 1 && host.endsWith(s.slice(1)) : s !== "" && host === s;
  });
}

export interface WebSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** One record's size, as every message is sent. */
const RS = 4096;
/** The aes128gcm header: salt (16), record size (4), key length (1), the sender's public key (65). */
const HEADER = 86;
/** The largest JSON that fits in what a push service promises to take: 4096 − 86 − 16 (tag) − 1 (delimiter). */
export const MAX_PLAINTEXT = RS - HEADER - 17;

/** The VAPID JWT is valid this long (RFC 8292 allows a day) and reused for an hour per push service. */
const VAPID_VALIDITY = 12 * 60 * 60;
const VAPID_REUSE = 60 * 60 * 1000;
/** How many push services' tokens are kept at once (one per host: FCM, Mozilla, Apple, WNS's many). */
const VAPID_ORIGINS = 100;
/** How much of a failed answer is read: enough for its reason, never the whole of what the other end sends. */
const ANSWER_BYTES = 4096;

/** The start of a body, at most `max` bytes of it, then it is let go: an endless body is read no further. */
async function head(res: Response, max = ANSWER_BYTES): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      size += value.length;
    }
  } catch {
    // Cut off (the timeout, the connection): what came is all there is.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(concat(...parts).slice(0, max));
}

/** A P-256 key from its uncompressed public point (65 bytes) and, for a private key, its 32-byte d. */
function jwk(publicPoint: Uint8Array, d?: Uint8Array): JsonWebKey {
  if (publicPoint.length !== 65 || publicPoint[0] !== 4) throw new Error("not an uncompressed P-256 point");
  if (d && d.length !== 32) throw new Error("not a 32-byte P-256 private key");
  return {
    kty: "EC",
    crv: "P-256",
    x: b64url(publicPoint.slice(1, 33)),
    y: b64url(publicPoint.slice(33, 65)),
    ...(d ? { d: b64url(d) } : {}),
    ext: true,
  };
}

async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, bytes: number): Promise<Bytes> {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** The sender's side of one message: a fresh ECDH key pair and salt, or given ones (the RFC's example, in a test). */
export interface EncryptOptions {
  salt?: Uint8Array;
  senderPrivate?: Uint8Array;
  senderPublic?: Uint8Array;
}

/**
 * RFC 8291: the body for one subscription, the aes128gcm header (salt, record size, the sender's public key) and
 * the one encrypted record.
 */
export async function encrypt(sub: Pick<WebSubscription, "p256dh" | "auth">, plaintext: Uint8Array, o: EncryptOptions = {}): Promise<Bytes> {
  if (plaintext.length > MAX_PLAINTEXT) throw new RangeError(`payload too large: ${plaintext.length} bytes, ${MAX_PLAINTEXT} at most`);
  const uaPublic = fromB64url(sub.p256dh);
  const authSecret = fromB64url(sub.auth);
  if (authSecret.length !== 16) throw new Error("the subscription's auth secret is not 16 bytes");

  let senderKey: CryptoKey;
  let asPublic: Bytes;
  if (o.senderPrivate && o.senderPublic) {
    senderKey = await crypto.subtle.importKey("jwk", jwk(o.senderPublic, o.senderPrivate), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
    asPublic = new Uint8Array(o.senderPublic);
  } else {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    senderKey = pair.privateKey;
    asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  }
  const receiverKey = await crypto.subtle.importKey("jwk", jwk(uaPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: receiverKey }, senderKey, 256));

  const ikm = await hkdf(authSecret, ecdhSecret, concat(utf8("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = o.salt ? new Uint8Array(o.salt) : crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);

  // The last (and only) record ends with the delimiter 0x02, no padding.
  const record = concat(plaintext, new Uint8Array([2]));
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, record));

  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RS);
  header[20] = asPublic.length;
  return concat(header, asPublic, ciphertext);
}

async function vapidSigner(keys: VapidKeys): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", jwk(fromB64url(keys.publicKey), fromB64url(keys.privateKey)), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

async function vapidJwt(audience: string, subject: string, signer: CryptoKey, now: number): Promise<string> {
  const header = b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64url(JSON.stringify({ aud: audience, exp: Math.floor(now / 1000) + VAPID_VALIDITY, sub: subject }));
  const input = `${header}.${claims}`;
  // WebCrypto returns the raw r||s (IEEE P1363) signature, which is what JWS ES256 expects.
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, utf8(input)));
  return `${input}.${b64url(signature)}`;
}

/** RFC 8292: `vapid t=<JWT for the endpoint's origin>, k=<public key>`, valid for 12 hours. */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, now = Date.now()): Promise<string> {
  const jwt = await vapidJwt(new URL(endpoint).origin, keys.subject, await vapidSigner(keys), now);
  return `vapid t=${jwt}, k=${b64url(fromB64url(keys.publicKey))}`;
}

/** A VAPID key pair as web push libraries write it: the public point and the private scalar, base64url. */
export async function generateVapidKeys(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicKey = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const { d } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  if (!d) throw new Error("the generated key has no private part");
  return { publicKey, privateKey: d };
}

function checkVapid(v: VapidKeys | undefined): VapidKeys {
  if (!v || typeof v.publicKey !== "string" || typeof v.privateKey !== "string" || typeof v.subject !== "string") {
    throw new TypeError("direct-push webPush: vapid { publicKey, privateKey, subject } is required");
  }
  const keys = { publicKey: v.publicKey.trim(), privateKey: v.privateKey.trim(), subject: v.subject.trim() };
  let point: Uint8Array;
  let d: Uint8Array;
  try {
    point = fromB64url(keys.publicKey);
    d = fromB64url(keys.privateKey);
  } catch {
    throw new TypeError("direct-push webPush: the VAPID keys are not base64url");
  }
  if (point.length !== 65 || point[0] !== 4) throw new TypeError("direct-push webPush: the VAPID public key is not an uncompressed P-256 point (65 bytes)");
  if (d.length !== 32) throw new TypeError("direct-push webPush: the VAPID private key is not 32 bytes");
  // Apple's push service refuses any other subject, and RFC 8292 asks for one of these.
  if (!/^(mailto:|https:)/.test(keys.subject)) throw new TypeError("direct-push webPush: the VAPID subject is a mailto: or https: URL");
  // Kept in RFC 8292's form whatever form they came in (standard base64, padded, as `openssl … | base64` prints):
  // the public key goes out as it is in `k=`, and Apple refuses one that isn't unpadded base64url.
  return { ...keys, publicKey: b64url(point), privateKey: b64url(d) };
}

/**
 * A 403 that says the subscription belongs to another VAPID key: Apple's `VapidPkHashMismatch` (JSON), FCM's "the
 * key in the authorization header does not correspond to the sender ID used to subscribe this user".
 */
function otherKey(text: string): boolean {
  try {
    if ((JSON.parse(text) as { reason?: unknown } | null)?.reason === "VapidPkHashMismatch") return true;
  } catch {
    // Not JSON: FCM answers in plain text.
  }
  return /does not correspond to the sender ID/i.test(text);
}

export function webPush(o: WebPushOptions): Sender {
  const keys = checkVapid(o.vapid);
  const timeoutMs = o.timeoutMs ?? 15_000;
  const services = o.pushServices ?? PUSH_SERVICES;
  const send: typeof fetch = (input, init) => (o.fetch ?? globalThis.fetch)(input, init);

  const signer = singleFlight(async () => {
    try {
      return { value: await vapidSigner(keys), until: Number.POSITIVE_INFINITY };
    } catch {
      throw new ConfigError("the VAPID keys do not load as a P-256 pair");
    }
  }, 10_000);
  const tokens = new Map<string, Cached<string>>();
  const authorization = (origin: string) => {
    let cached = tokens.get(origin);
    if (!cached) {
      cached = singleFlight(async () => {
        const now = Date.now();
        const jwt = await vapidJwt(origin, keys.subject, await signer.get(), now);
        return { value: `vapid t=${jwt}, k=${keys.publicKey}`, until: now + VAPID_REUSE };
      });
      // The oldest goes first: a token is only a signature saved.
      if (tokens.size >= VAPID_ORIGINS) tokens.delete(tokens.keys().next().value!);
      tokens.set(origin, cached);
    }
    return cached.get();
  };

  return {
    platform: "web",
    // A 403 for another key blames the VAPID key: a proof that it works holds for this one only.
    id: hash(`web ${keys.publicKey}`),
    async send(device: Device, message: Message): Promise<Result> {
      if (device.platform !== "web") return skipped(device, "wrong-platform");
      if (message.silent) return skipped(device, "silent-not-supported");
      const plaintext = utf8(JSON.stringify(webPayload(message)));
      if (plaintext.length > MAX_PLAINTEXT) return answer(device, { status: 413, reason: "PayloadTooLarge" });

      // Decided here: a subscription that can't be written to never will be.
      const invalid = (error: unknown) =>
        answer(device, { status: 400, reason: `InvalidSubscription: ${error instanceof Error ? error.message : String(error)}`, dead: true });
      let url: URL;
      try {
        url = new URL(device.endpoint);
      } catch (error) {
        return invalid(error);
      }
      // Not a browser's push service: whoever registered it chose where the server would send, and it doesn't.
      if (!isPushService(url, services)) return skipped(device, "unknown-push-service");
      const origin = url.origin;
      let body: Bytes;
      try {
        body = await encrypt(device, plaintext);
      } catch (error) {
        return invalid(error);
      }

      try {
        const res = await send(device.endpoint, {
          method: "POST",
          headers: {
            authorization: await authorization(origin),
            "content-encoding": "aes128gcm",
            "content-type": "application/octet-stream",
            ...webHeaders(message),
          },
          body,
          // The endpoint is whatever a browser (or whoever registered it) said: a redirect would send this request,
          // and the answer, to a place nobody checked.
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
          await res.body?.cancel().catch(() => undefined);
          return answer(device, { status: res.status, reason: "Redirect: a push service never redirects" });
        }
        const id = res.headers.get("location") ?? undefined;
        if (res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return answer(device, { ok: true, status: res.status, id });
        }
        const text = await head(res);
        const base = { status: res.status, reason: text.trim().slice(0, 200) || `HTTP ${res.status}`, retryAfter: retryAfter(res.headers.get("retry-after")) };
        if (res.status === 404 || res.status === 410) return answer(device, { ...base, dead: true });
        if (res.status === 403) return answer(device, otherKey(text) ? { ...base, dead: true } : { ...base, config: true });
        if (res.status === 413) return answer(device, base);
        if (res.status === 429 || res.status >= 500) return answer(device, { ...base, retryable: true });
        return answer(device, { ...base, config: true });
      } catch (error) {
        return failure(device, error);
      }
    },
  };
}
