/**
 * Apple Push Notification service, straight: HTTP/2 to api.push.apple.com, authenticated with a provider token, an
 * ES256 JWT signed with the team's .p8 key. No certificates to renew: one key serves every app of the team and both
 * environments.
 *
 * APNs speaks HTTP/2 only. Deno's fetch (Supabase Edge Functions) negotiates it; Node's global fetch does not, and
 * fails, so on Node, Bun, Vercel or Lambda the sender takes `direct-push/node`'s fetch over node:http2.
 *
 * What a token's answer means:
 *
 * - **Environments.** A token from an Xcode build lives in the sandbox; TestFlight and the App Store, in
 *   production. A device whose environment is unknown is tried in the sender's default first; a `BadDeviceToken`
 *   is then tried in the other one, always, even when the device said which it was, because a Release build signed
 *   for development says production with a sandbox token, and trusting the label deleted good tokens. The result's
 *   `env` is the one that answered, to store.
 * - **Dead** is only what APNs says for certain: 410 (with when, in `invalidSince`, so a token registered again
 *   since is kept), `BadDeviceToken` in both environments, `DeviceTokenNotForTopic` (another app's token; `createPush`
 *   believes it only once the topic has taken a push, and holds back when most tokens say so at once, since then the
 *   topic is what is wrong).
 * - **Our side** (`config`): a key, team or topic that doesn't match, a malformed header. Never the token's fault.
 * - **Again later** (`retryable`): 429, 500, 503, the network, the timeout.
 * - `ExpiredProviderToken` (a token older than an hour, or a clock that drifted) drops the cached token and the push
 *   is sent once more with a new one.
 */

import {
  ConfigError,
  answer,
  apnsRequest,
  failure,
  hash,
  readJson,
  retryAfter,
  skipped,
  type ApnsEnv,
  type ApnsRequest,
  type Device,
  type Message,
  type Result,
  type Sender,
} from "../message.ts";
import { utf8 } from "./base64.ts";
import { importSigner, signJwt, singleFlight, type Cached } from "./jwt.ts";

export interface ApnsOptions {
  /** The .p8 key's id (10 characters, Certificates, Identifiers & Profiles → Keys). */
  keyId: string;
  /** The team id (10 characters). */
  teamId: string;
  /** The .p8 file's contents: the PEM, the PEM with literal `\n`, or base64 of the PEM. */
  privateKey: string;
  /** The app's bundle id. Live Activities and the other push types add Apple's suffix to it. */
  topic: string;
  /** Where a device of unknown environment is tried first. `production` unless given. */
  env?: ApnsEnv;
  /** A fetch that speaks HTTP/2 (`direct-push/node`'s on Node). The global one unless given. */
  fetch?: typeof fetch;
  /** Per request, 15 s unless given. */
  timeoutMs?: number;
}

export const APNS_HOSTS: Readonly<Record<ApnsEnv, string>> = {
  production: "https://api.push.apple.com",
  sandbox: "https://api.sandbox.push.apple.com",
};

/** Apple accepts a provider token for an hour and refuses one renewed more often than every 20 minutes. */
const PROVIDER_TOKEN_LIFETIME = 50 * 60 * 1000;

const other = (env: ApnsEnv): ApnsEnv => (env === "production" ? "sandbox" : "production");

interface Answer {
  status: number;
  reason?: string;
  id?: string;
  timestamp?: number;
  retryAfter?: number;
}

/** The options checked, trimmed: what a sender, or a connection shared by several, is made from. */
export function apnsKey(o: ApnsOptions): { keyId: string; teamId: string; privateKey: string; topic: string } {
  for (const k of ["keyId", "teamId", "privateKey", "topic"] as const) {
    if (typeof o[k] !== "string" || !o[k].trim()) throw new TypeError(`direct-push apns: ${k} is required`);
  }
  return { keyId: o.keyId.trim(), teamId: o.teamId.trim(), privateKey: o.privateKey, topic: o.topic.trim() };
}

/**
 * The provider token of one key: signed once, kept 50 minutes, one signing in flight however many ask. Every sender
 * makes its own unless it is handed one (`direct-push/node` hands every sender of a key the same, with the same
 * connection: Apple refuses a token renewed more often than every 20 minutes on one connection).
 */
export function providerToken(keyId: string, teamId: string, privateKey: string): Cached<string> {
  return singleFlight(async () => {
    const now = Date.now();
    const key = await importSigner(privateKey, "ES256");
    const jwt = await signJwt({ alg: "ES256", kid: keyId }, { iss: teamId, iat: Math.floor(now / 1000) }, key);
    return { value: jwt, until: now + PROVIDER_TOKEN_LIFETIME };
  }, 10_000);
}

export function apns(o: ApnsOptions): Sender {
  return apnsSender(o);
}

/** `apns()`, optionally with a provider token shared with other senders of the same key (`direct-push/node`). */
export function apnsSender(o: ApnsOptions, shared?: Cached<string>): Sender {
  const { keyId, teamId, privateKey, topic } = apnsKey(o);
  const defaultEnv: ApnsEnv = o.env === "sandbox" ? "sandbox" : "production";
  const timeoutMs = o.timeoutMs ?? 15_000;
  const send: typeof fetch = (input, init) => (o.fetch ?? globalThis.fetch)(input, init);
  const bearer = shared ?? providerToken(keyId, teamId, privateKey);

  async function post(env: ApnsEnv, token: string, req: ApnsRequest): Promise<Answer> {
    for (let attempt = 0; ; attempt += 1) {
      const jwt = await bearer.get();
      const res = await send(`${APNS_HOSTS[env]}/3/device/${encodeURIComponent(token)}`, {
        method: "POST",
        headers: { authorization: `bearer ${jwt}`, ...req.headers },
        body: req.body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const id = res.headers.get("apns-id") ?? undefined;
      if (res.status === 200) {
        await res.body?.cancel().catch(() => undefined);
        return { status: 200, id };
      }
      const json = (await readJson(res)) as { reason?: unknown; timestamp?: unknown } | null;
      const reason = typeof json?.reason === "string" ? json.reason : `HTTP ${res.status}`;
      if (res.status === 403 && reason === "ExpiredProviderToken" && attempt === 0) {
        bearer.drop(jwt);
        continue;
      }
      const timestamp = Number(json?.timestamp);
      return {
        status: res.status,
        reason,
        id,
        timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined,
        retryAfter: retryAfter(res.headers.get("retry-after")),
      };
    }
  }

  return {
    platform: "apns",
    // A `DeviceTokenNotForTopic` blames the team and the topic: a proof that they work holds for these two only.
    id: hash(`apns ${teamId} ${topic}`),
    async send(device: Device, message: Message): Promise<Result> {
      if (device.platform !== "apns") return skipped(device, "wrong-platform");
      const req = apnsRequest(message, topic);
      if (utf8(req.body).length > req.limit) return answer(device, { status: 413, reason: "PayloadTooLarge" });

      let env = device.env ?? defaultEnv;
      let a: Answer;
      let bothBad = false;
      try {
        a = await post(env, device.token, req);
        if (a.reason === "BadDeviceToken") {
          env = other(env);
          a = await post(env, device.token, req);
          bothBad = a.reason === "BadDeviceToken";
        }
      } catch (error) {
        return failure(device, notHttp2(error) ? new ConfigError(NOT_HTTP2) : error);
      }
      return classify(device, a, env, bothBad);
    },
  };
}

const NOT_HTTP2 = "this fetch speaks HTTP/1.1 and APNs takes HTTP/2 only: on Node or Bun, import from direct-push/node (or pass its http2Fetch())";

/**
 * A fetch that spoke HTTP/1.1 to APNs and could not read the HTTP/2 that came back: Node's global fetch ("Response
 * does not match the HTTP/1.1 protocol", an HTTPParserError), Bun's ("Malformed_HTTP_Response"), workerd's ("invalid
 * HTTP version parsed"). That is our setup, not the network: retried, it fails the same way every time.
 */
function notHttp2(error: unknown): boolean {
  const cause = (error as { cause?: unknown } | null)?.cause;
  const text = [error, cause].map((e) => (e instanceof Error ? `${e.name} ${e.message}` : String(e ?? ""))).join(" ");
  return /HTTPParserError|does not match the HTTP\/1\.1 protocol|Malformed_HTTP_Response|invalid HTTP version/i.test(text);
}

/** Reasons that mean the token itself is gone or was never this app's. */
const DEAD = new Set(["Unregistered", "ExpiredToken", "BadDeviceToken", "DeviceTokenNotForTopic", "MissingDeviceToken"]);

function classify(device: Device & { platform: "apns" }, a: Answer, env: ApnsEnv, bothBad: boolean): Result {
  // The environment that answered for the token, when it says something about the token: it took it, it knows it
  // is gone, or it knows it belongs to another app. Worth storing when it isn't what the device said.
  const learned = env !== device.env ? env : undefined;
  if (a.status === 200) return answer(device, { ok: true, status: 200, id: a.id, env: learned });

  const base = { status: a.status, reason: a.reason, id: a.id, retryAfter: a.retryAfter };
  if (a.status === 410 || (a.reason !== undefined && DEAD.has(a.reason))) {
    return answer(device, {
      ...base,
      dead: true,
      env: bothBad ? undefined : learned,
      invalidSince: a.status === 410 ? a.timestamp : undefined,
    });
  }
  if (a.status === 413 || a.reason === "PayloadTooLarge") return answer(device, base);
  if (a.status === 429 || a.status >= 500 || a.reason === "IdleTimeout") return answer(device, { ...base, retryable: true });
  return answer(device, { ...base, config: true });
}
