/**
 * direct-push: push notifications from your own backend, straight to Apple (APNs), Google (FCM HTTP v1) and the
 * browsers' push services (Web Push), with WebCrypto and fetch and nothing else.
 *
 * This entry point is the library, with no storage and nothing to keep: the three senders, `createPush` to send one
 * message to any mix of devices, the message's mapping onto each service, and a few helpers. A server that keeps
 * the devices and an outbox with retries is `direct-push/server`, on any database (`/sqlite`, `/postgres`, `/d1`);
 * on Node, `direct-push/node` is this same entry point with APNs over node:http2.
 *
 * ## No middleman
 *
 * Every service already has an HTTP API: APNs takes a JWT signed with the team's .p8 key, FCM an access token
 * Google gives for a JWT signed with the service account's key, Web Push a message encrypted for the subscription
 * and a JWT for the push service. None of it needs an SDK, a relay or an account somewhere else, and doing it here
 * means the answers come back here too: which device is gone, which environment a token belongs to, which key is
 * wrong.
 *
 * ## What an answer means
 *
 * Each result says whether the device is `dead` (delete it), the failure `retryable` (try later) or `config` (our
 * side is wrong: alert, and never delete devices for it). Those three are where the care went: a wrong bundle id
 * or Firebase project makes every token look dead at once, and believing it would wipe them all, so `createPush`
 * believes such an answer only once the setting has had a push go through, and holds back when most say so.
 */

export {
  APNS_MAX_PAYLOAD,
  APNS_MAX_VOIP_PAYLOAD,
  FCM_MAX_PAYLOAD,
  apnsRequest,
  deviceToken,
  fcmData,
  fcmMessage,
  lifetime,
  webHeaders,
  webPayload,
  type ApnsEnv,
  type ApnsPushType,
  type ApnsRequest,
  type Device,
  type FcmMessage,
  type Message,
  type Platform,
  type Result,
  type Sender,
  type WebPayload,
} from "./message.ts";
export { APNS_HOSTS, apns, type ApnsOptions } from "./senders/apns.ts";
export { fcm, type FcmOptions, type ServiceAccount } from "./senders/fcm.ts";
export { MAX_PLAINTEXT, PUSH_SERVICES, generateVapidKeys, isPushService, webPush, type VapidKeys, type WebPushOptions } from "./senders/webpush.ts";
export { createPush, type Proof, type Push, type PushOptions } from "./push.ts";
export { pushFromEnv, type EnvPushOptions, type EnvSource } from "./env.ts";

/**
 * A raw APNs device token, in hex. Today 32 bytes, but Apple documents the length as variable (don't hard-code it),
 * so any even-length hex string up to 200 bytes is one. An Expo token (`ExponentPushToken[…]`) or an FCM token never is.
 */
export function isApnsToken(token: string): boolean {
  return /^(?:[0-9a-fA-F]{2}){32,200}$/.test(token);
}

/**
 * A date as Swift's `Date` encodes it by default: seconds since 2001-01-01T00:00:00Z. Dates inside a Live Activity's
 * `content-state` are decoded that way, while `timestamp`, `stale-date` and `dismissal-date` next to them are UNIX
 * seconds.
 */
export function appleReferenceDate(date: Date | string | number): number {
  const ms = date instanceof Date ? date.getTime() : typeof date === "string" ? Date.parse(date) : date;
  return ms / 1000 - 978307200;
}
