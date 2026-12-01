/**
 * The services from the environment, under the names apps already use for them:
 *
 *   APNS_KEY_ID APNS_TEAM_ID APNS_PRIVATE_KEY APNS_BUNDLE_ID   the .p8 key, its team and the app (all four, or no APNs)
 *   APNS_ENV                                                   sandbox (or development) for a device of unknown
 *                                                              environment to be tried there first; production otherwise
 *   FCM_SERVICE_ACCOUNT                                        the service account's JSON key, whole
 *   VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT           Web Push (all three, or no Web Push)
 *
 * A platform whose variables are missing is left out, and `createPush` then answers its devices `not-configured`;
 * one whose variables are there but wrong fails loudly when the push is created, which is when it can be fixed.
 */

import type { ApnsEnv } from "./message.ts";
import type { PushOptions } from "./push.ts";
import type { ApnsOptions } from "./senders/apns.ts";
import type { FcmOptions } from "./senders/fcm.ts";
import type { WebPushOptions } from "./senders/webpush.ts";

export type EnvSource = Record<string, string | undefined> | ((name: string) => string | undefined);

/** `PushOptions` with each service as options (never a ready sender), so it can be read or changed before use. */
export interface EnvPushOptions extends PushOptions {
  apns?: ApnsOptions;
  fcm?: FcmOptions;
  web?: WebPushOptions;
}

export function pushFromEnv(env: EnvSource): EnvPushOptions {
  const get = typeof env === "function" ? env : (name: string) => env[name];
  // Empty counts as missing: a secret set to nothing is a secret not set.
  const read = (name: string) => {
    const value = get(name)?.trim();
    return value ? value : undefined;
  };

  const o: EnvPushOptions = {};
  const keyId = read("APNS_KEY_ID");
  const teamId = read("APNS_TEAM_ID");
  const privateKey = read("APNS_PRIVATE_KEY");
  const topic = read("APNS_BUNDLE_ID");
  if (keyId && teamId && privateKey && topic) o.apns = { keyId, teamId, privateKey, topic, env: apnsEnv(read("APNS_ENV")) };

  const serviceAccount = read("FCM_SERVICE_ACCOUNT");
  if (serviceAccount) o.fcm = { serviceAccount };

  const publicKey = read("VAPID_PUBLIC_KEY");
  const vapidPrivate = read("VAPID_PRIVATE_KEY");
  const subject = read("VAPID_SUBJECT");
  if (publicKey && vapidPrivate && subject) o.web = { vapid: { publicKey, privateKey: vapidPrivate, subject } };
  return o;
}

/** Apple's entitlement says `development` where its hosts say sandbox; both mean the same place. */
function apnsEnv(value: string | undefined): ApnsEnv {
  const v = value?.toLowerCase();
  return v === "sandbox" || v === "development" ? "sandbox" : "production";
}
