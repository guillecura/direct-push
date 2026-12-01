import { test } from "node:test";
import assert from "node:assert/strict";
import { appleReferenceDate, createPush, generateVapidKeys, isApnsToken, pushFromEnv } from "../src/index.ts";
import { p8, serviceAccount } from "./fixtures.ts";

test("pushFromEnv reads the names the apps already use, and leaves out a platform whose variables are missing", async () => {
  const key = await p8();
  const sa = await serviceAccount();
  const vapid = await generateVapidKeys();
  const env: Record<string, string | undefined> = {
    APNS_KEY_ID: "KEY1234567",
    APNS_TEAM_ID: " TEAM123456\n",
    APNS_PRIVATE_KEY: key.pem.replace(/\n/g, "\\n"),
    APNS_BUNDLE_ID: "com.example.app",
    APNS_ENV: "sandbox",
    FCM_SERVICE_ACCOUNT: JSON.stringify(sa.account),
    VAPID_PUBLIC_KEY: vapid.publicKey,
    VAPID_PRIVATE_KEY: vapid.privateKey,
    VAPID_SUBJECT: "mailto:team@example.com",
  };
  const o = pushFromEnv(env);
  assert.deepEqual(o.apns, { keyId: "KEY1234567", teamId: "TEAM123456", privateKey: env.APNS_PRIVATE_KEY, topic: "com.example.app", env: "sandbox" });
  assert.deepEqual(o.fcm, { serviceAccount: env.FCM_SERVICE_ACCOUNT });
  assert.deepEqual(o.web, { vapid: { publicKey: vapid.publicKey, privateKey: vapid.privateKey, subject: "mailto:team@example.com" } });
  assert.deepEqual(createPush(o).platforms, ["apns", "fcm", "web"]);

  // As a function (Deno.env.get), with APNs missing its bundle id and Web Push its subject: only FCM.
  const partial = pushFromEnv((name) => (name === "APNS_BUNDLE_ID" || name === "VAPID_SUBJECT" ? "" : env[name]));
  assert.deepEqual(Object.keys(partial), ["fcm"]);
  assert.deepEqual(pushFromEnv({}), {});
  assert.equal(pushFromEnv({ ...env, APNS_ENV: undefined }).apns?.env, "production");
  assert.equal(pushFromEnv({ ...env, APNS_ENV: "Development" }).apns?.env, "sandbox");
});

test("isApnsToken: hex of 32 to 200 bytes, any case; never an Expo or FCM token", () => {
  assert.equal(isApnsToken("a".repeat(64)), true);
  assert.equal(isApnsToken("AbCd".repeat(16)), true);
  assert.equal(isApnsToken("ab".repeat(100)), true, "Apple says the length may change");
  assert.equal(isApnsToken("ab".repeat(201)), false);
  assert.equal(isApnsToken("a".repeat(63)), false);
  assert.equal(isApnsToken("ab".repeat(31)), false);
  assert.equal(isApnsToken("ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]"), false);
  assert.equal(isApnsToken("dGVzdA:APA91bH-fcm-token_with-colon".padEnd(152, "x")), false);
});

test("appleReferenceDate: seconds since 2001, as Swift's Date decodes them, from a Date, a string or milliseconds", () => {
  assert.equal(appleReferenceDate(new Date("2001-01-01T00:00:00Z")), 0);
  assert.equal(appleReferenceDate("2001-01-01T00:01:00.500Z"), 60.5);
  assert.equal(appleReferenceDate(Date.UTC(2026, 10, 30, 14)), (Date.UTC(2026, 10, 30, 14) - Date.UTC(2001, 0, 1)) / 1000);
});
