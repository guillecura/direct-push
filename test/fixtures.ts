import { b64url, base64, fromB64url, utf8 } from "../src/senders/base64.ts";

/** A throwaway key as the services hand them over: a PKCS#8 PEM (an APNs .p8, a service account's private_key). */
export async function pem(algorithm: EcKeyGenParams | RsaHashedKeyGenParams): Promise<{ pem: string; publicKey: CryptoKey }> {
  const pair = (await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
  const body = base64(new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)));
  const lines = body.match(/.{1,64}/g)!.join("\n");
  return { pem: `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`, publicKey: pair.publicKey };
}

export const p8 = () => pem({ name: "ECDSA", namedCurve: "P-256" });
export const rsa = () =>
  pem({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" });

/** A service account's key file, as Firebase gives it (its token_uri pointing at the fake). */
export async function serviceAccount(projectId = "app-test") {
  const key = await rsa();
  return {
    account: {
      type: "service_account",
      project_id: projectId,
      client_email: `push@${projectId}.iam.gserviceaccount.com`,
      private_key: key.pem,
      token_uri: "https://oauth2.googleapis.com/token",
    },
    publicKey: key.publicKey,
  };
}

/** A browser's subscription: its keys, and the private half to read what was sent to it. */
export async function subscription(endpoint = "https://updates.push.services.mozilla.com/wpush/v2/abc") {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const uaPrivate = fromB64url((await crypto.subtle.exportKey("jwk", pair.privateKey)).d!);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    device: { platform: "web" as const, endpoint, p256dh: b64url(uaPublic), auth: b64url(auth) },
    uaPublic,
    uaPrivate,
    auth,
  };
}

export async function vapid() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  return {
    keys: {
      publicKey: b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
      privateKey: (await crypto.subtle.exportKey("jwk", pair.privateKey)).d!,
      subject: "mailto:team@example.com",
    },
    publicKey: pair.publicKey,
  };
}

export interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | Uint8Array | null;
  /** The body as JSON, when it is text. */
  json: unknown;
}

/**
 * A fetch to inject: records each request and answers it with `answer` (a Response, or a throw for the network).
 * Also counts how many are in flight at once.
 */
export function fakeFetch(answer: (call: Call, signal: AbortSignal | null) => Response | Promise<Response>) {
  const calls: Call[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const raw = init?.body ?? null;
    const body = typeof raw === "string" ? raw : raw instanceof Uint8Array ? raw : raw === null ? null : String(raw);
    let json: unknown = undefined;
    if (typeof body === "string") {
      try {
        json = JSON.parse(body);
      } catch {
        json = undefined;
      }
    }
    const call = { url, method: init?.method ?? "GET", headers, body, json };
    calls.push(call);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      return await answer(call, init?.signal ?? null);
    } finally {
      inFlight -= 1;
    }
  }) as typeof fetch;
  return { fetch: fake, calls, max: () => maxInFlight };
}

/** Never answers; rejects when the request's signal aborts, as fetch does on a timeout. */
export function hang(signal: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    // AbortSignal.timeout's timer doesn't hold the event loop open: on Node 22 the test would end before it fires.
    const open = setInterval(() => {}, 1_000);
    signal?.addEventListener("abort", () => (clearInterval(open), reject(signal.reason)), { once: true });
  });
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** A JWT's parts, decoded. */
export function decodeJwt(jwt: string) {
  const [h, c, s] = jwt.split(".");
  const text = (part: string) => new TextDecoder().decode(fromB64url(part));
  return { header: JSON.parse(text(h!)), claims: JSON.parse(text(c!)), signature: fromB64url(s!), input: utf8(`${h}.${c}`) };
}

export const hexToken = (c: string) => c.repeat(64);

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, key, bytes * 8),
  );
}

/** The browser's side: decrypts a body with the subscription's private key and auth secret. */
export async function decrypt(body: Uint8Array, uaPublic: Uint8Array, uaPrivate: Uint8Array, auth: Uint8Array) {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idlen = body[20]!;
  const asPublic = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  const point = (p: Uint8Array, d?: Uint8Array): JsonWebKey => ({
    kty: "EC", crv: "P-256", x: b64url(p.slice(1, 33)), y: b64url(p.slice(33)), ...(d ? { d: b64url(d) } : {}),
  });
  const mine = await crypto.subtle.importKey("jwk", point(uaPublic, uaPrivate), { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const theirs = await crypto.subtle.importKey("jwk", point(asPublic), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: theirs }, mine, 256));
  const info = new Uint8Array([...utf8("WebPush: info\0"), ...uaPublic, ...asPublic]);
  const ikm = await hkdf(auth, secret, info, 32);
  const cek = await hkdf(salt, ikm, utf8("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, utf8("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const record = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  return { rs, idlen, delimiter: record[record.length - 1], text: new TextDecoder().decode(record.slice(0, -1)) };
}
