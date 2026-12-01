/**
 * Firebase Cloud Messaging, HTTP v1, without the Firebase Admin SDK: the service account's key signs a JWT (RS256),
 * Google trades it for an access token (scope `firebase.messaging`), and each message is one POST. The access token
 * lasts an hour; it is kept by the sender, made once however many sends ask at the same time, renewed five minutes
 * before it ends, and dropped and renewed once when FCM answers 401 with it anyway (a revoked key, a clock that
 * drifted).
 *
 * What an answer means:
 *
 * - **Dead**: 404 `UNREGISTERED` (the app was removed, or the token rotated), a 400 that says the registration token
 *   is not valid, and 403 `SENDER_ID_MISMATCH` (a token of another Firebase project; `createPush` believes it only
 *   once the project has taken a push, and holds back when most tokens say so at once, since then the project is what
 *   is wrong). A 404 without `UNREGISTERED` is a wrong project id, not a dead token.
 * - **Again later**: 429 and 5xx, honouring Retry-After; the network; the timeouts (on the token exchange too).
 * - **Our side**: everything else, the token exchange refused included.
 */

import {
  ConfigError,
  FCM_MAX_PAYLOAD,
  answer,
  failure,
  fcmMessage,
  fcmPayloadSize,
  hash,
  readJson,
  retryAfter,
  skipped,
  type Device,
  type Message,
  type Result,
  type Sender,
} from "../message.ts";
import { fromBase64, fromUtf8 } from "./base64.ts";
import { importSigner, signJwt, singleFlight } from "./jwt.ts";

/** The service account's JSON key, as Firebase hands it over (Project settings → Service accounts). */
export interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface FcmOptions {
  /** The key file's JSON, as an object or as text (base64 of it works too). */
  serviceAccount: ServiceAccount | string;
  fetch?: typeof fetch;
  /** Per request, the token exchange and each send, 15 s unless given. */
  timeoutMs?: number;
}

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TOKEN_URI = "https://oauth2.googleapis.com/token";
const FCM_HOST = "https://fcm.googleapis.com";
/** Renewed this long before Google says it ends, so a token never expires between asking and sending. */
const EARLY = 5 * 60 * 1000;

export function serviceAccount(input: ServiceAccount | string): ServiceAccount {
  let sa: unknown = input;
  if (typeof input === "string") {
    let text = input.trim();
    if (!text.startsWith("{")) {
      try {
        text = fromUtf8(fromBase64(text));
      } catch {
        // Neither JSON nor base64: said below.
      }
    }
    try {
      sa = JSON.parse(text);
    } catch {
      throw new TypeError("direct-push fcm: the service account is not JSON (the key file's contents are expected)");
    }
  }
  const s = sa as Partial<ServiceAccount> | null;
  if (!s || typeof s.project_id !== "string" || typeof s.client_email !== "string" || typeof s.private_key !== "string") {
    throw new TypeError("direct-push fcm: the service account needs project_id, client_email and private_key");
  }
  return { project_id: s.project_id, client_email: s.client_email, private_key: s.private_key, token_uri: s.token_uri };
}

export function fcm(o: FcmOptions): Sender {
  const sa = serviceAccount(o.serviceAccount);
  const tokenUri = sa.token_uri || TOKEN_URI;
  const timeoutMs = o.timeoutMs ?? 15_000;
  const send: typeof fetch = (input, init) => (o.fetch ?? globalThis.fetch)(input, init);
  const url = `${FCM_HOST}/v1/projects/${encodeURIComponent(sa.project_id)}/messages:send`;

  const accessToken = singleFlight(async () => {
    const now = Date.now();
    const iat = Math.floor(now / 1000);
    const key = await importSigner(sa.private_key, "RS256");
    const assertion = await signJwt(
      { alg: "RS256", typ: "JWT" },
      { iss: sa.client_email, scope: SCOPE, aud: tokenUri, iat, exp: iat + 3600 },
      key,
    );
    const res = await send(tokenUri, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await readJson(res)) as { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } | null;
    if (!res.ok || typeof json?.access_token !== "string") {
      const why = String(json?.error_description ?? json?.error ?? `HTTP ${res.status}`);
      // Google busy is worth another try; a refused assertion (a deleted key, a wrong account) is not.
      if (res.status === 429 || res.status >= 500) throw new Error(`oauth ${res.status}: ${why}`);
      throw new ConfigError(`oauth ${res.status}: ${why}`);
    }
    const seconds = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 3600;
    return { value: json.access_token, until: now + seconds * 1000 - EARLY };
  }, 10_000);

  return {
    platform: "fcm",
    // A `SENDER_ID_MISMATCH` blames the project: a proof that it works holds for this one only.
    id: hash(`fcm ${sa.project_id}`),
    async send(device: Device, message: Message): Promise<Result> {
      if (device.platform !== "fcm") return skipped(device, "wrong-platform");
      const m = fcmMessage(device.token, message);
      if (fcmPayloadSize(m) > FCM_MAX_PAYLOAD) return answer(device, { status: 413, reason: "PayloadTooLarge" });
      const body = JSON.stringify({ message: m });
      try {
        for (let attempt = 0; ; attempt += 1) {
          const bearer = await accessToken.get();
          const res = await send(url, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
            body,
            signal: AbortSignal.timeout(timeoutMs),
          });
          const json = (await readJson(res)) as FcmAnswer | null;
          if (res.ok) return answer(device, { ok: true, status: res.status, id: typeof json?.name === "string" ? json.name : undefined });
          if (res.status === 401 && attempt === 0) {
            accessToken.drop(bearer);
            continue;
          }
          return classify(device, res.status, json, retryAfter(res.headers.get("retry-after")));
        }
      } catch (error) {
        return failure(device, error);
      }
    },
  };
}

interface FcmAnswer {
  name?: unknown;
  error?: { status?: unknown; message?: unknown; details?: unknown };
}

function classify(device: Device, status: number, json: FcmAnswer | null, after: number | undefined): Result {
  const details = Array.isArray(json?.error?.details) ? (json.error.details as { errorCode?: unknown }[]) : [];
  const detail = details.find((d) => typeof d?.errorCode === "string")?.errorCode as string | undefined;
  const code = detail ?? (typeof json?.error?.status === "string" ? json.error.status : "");
  const text = typeof json?.error?.message === "string" ? json.error.message : "";
  const reason = code ? (text ? `${code}: ${text}` : code) : text || `HTTP ${status}`;
  const base = { status, reason, retryAfter: after };

  // UNREGISTERED: removed or rotated. INVALID_ARGUMENT about the token: it never was one.
  if (code === "UNREGISTERED" || (status === 400 && /registration token/i.test(text))) return answer(device, { ...base, dead: true });
  if (code === "SENDER_ID_MISMATCH") return answer(device, { ...base, dead: true });
  if (status === 429 || status >= 500 || code === "QUOTA_EXCEEDED" || code === "UNAVAILABLE" || code === "INTERNAL") {
    return answer(device, { ...base, retryable: true });
  }
  return answer(device, { ...base, config: true });
}
