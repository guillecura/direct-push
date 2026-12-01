/**
 * The two signed tokens the senders need, with WebCrypto alone: APNs' provider token (ES256, the .p8 key) and the
 * assertion Google trades for an FCM access token (RS256, the service account's key). VAPID's ES256 JWT is built
 * the same way in `webpush.ts`, from a raw key instead of a PEM.
 *
 * And the cache both tokens live in. It belongs to one sender, not to the module, so two apps (two keys, two
 * service accounts) can share a process; and it is single-flight: the first batch of a cold start sends twenty
 * pushes at once, and twenty signings for one token is how APNs answers `TooManyProviderTokenUpdates` and Google
 * gets twenty token exchanges. One is made, and everyone waits for it.
 */

import { ConfigError } from "../message.ts";
import { b64url, fromBase64, fromUtf8, utf8, type Bytes } from "./base64.ts";

export type JwtAlgorithm = "ES256" | "RS256";

/**
 * A PKCS#8 key's bytes from how it is usually kept: the PEM itself, the PEM with its newlines written as `\n` (an
 * environment variable on one line), the PEM base64-encoded whole (secret stores that dislike newlines), or the
 * base64 between the armour lines.
 */
export function pkcs8(key: string): Bytes {
  let text = key.trim().replace(/\\n/g, "\n");
  if (!text.includes("-----BEGIN")) {
    try {
      const decoded = fromUtf8(fromBase64(text));
      if (decoded.includes("-----BEGIN")) text = decoded;
    } catch {
      // Not base64 at all: the import below says so.
    }
  }
  const body = text
    .replace(/-----BEGIN [^-]+-----/, "")
    .replace(/-----END [^-]+-----/, "")
    .replace(/\s+/g, "");
  return fromBase64(body);
}

/** The signing key, or a `ConfigError` that says what is wrong with it (never the key itself). */
export async function importSigner(key: string, alg: JwtAlgorithm): Promise<CryptoKey> {
  const algorithm = alg === "ES256"
    ? { name: "ECDSA", namedCurve: "P-256" }
    : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  let der: Bytes;
  try {
    der = pkcs8(key);
  } catch {
    throw new ConfigError(`the ${alg} private key is not a PEM (nor base64 of one)`);
  }
  try {
    return await crypto.subtle.importKey("pkcs8", der, algorithm, false, ["sign"]);
  } catch {
    throw new ConfigError(`the ${alg} private key does not load: a PKCS#8 ${alg === "ES256" ? "P-256 (.p8)" : "RSA"} key is expected`);
  }
}

export async function signJwt(header: Record<string, unknown>, claims: Record<string, unknown>, key: CryptoKey): Promise<string> {
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const algorithm = key.algorithm.name === "ECDSA" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  // WebCrypto returns the raw r||s (IEEE P1363) signature, which is what JWS ES256 expects; Node's crypto.sign
  // would give DER unless told otherwise.
  const signature = new Uint8Array(await crypto.subtle.sign(algorithm, key, utf8(input)));
  return `${input}.${b64url(signature)}`;
}

/** A value made once and shared until `until` (ms since 1970), or until it is dropped. */
export interface Cached<T> {
  get(): Promise<T>;
  /** Forgets `value` if it is still the one held: a token the service refused. One made since is kept. */
  drop(value: T): void;
}

/**
 * Single-flight: while one is being made, everyone who asks waits for that one. A failure is remembered for
 * `failFor` ms, so a key that won't load or an account Google refuses is tried once per moment, not once per device.
 */
export function singleFlight<T>(make: () => Promise<{ value: T; until: number }>, failFor = 0): Cached<T> {
  let held: { value: T; until: number } | null = null;
  let failed: { error: unknown; until: number } | null = null;
  let flight: Promise<T> | null = null;
  return {
    get() {
      const now = Date.now();
      if (held && now < held.until) return Promise.resolve(held.value);
      if (failed && now < failed.until) return Promise.reject(failed.error);
      flight ??= make()
        .then(
          (made) => {
            held = made;
            failed = null;
            return made.value;
          },
          (error: unknown) => {
            if (failFor > 0) failed = { error, until: Date.now() + failFor };
            throw error;
          },
        )
        .finally(() => {
          flight = null;
        });
      return flight;
    },
    drop(value) {
      if (held?.value === value) held = null;
    },
  };
}
