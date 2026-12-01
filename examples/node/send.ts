// node send.ts <fcm token>  (the library alone, no server: one message, and what each device answered)
//
// From direct-push/node, so an APNs device would go over HTTP/2. The services come from the environment
// (APNS_*, FCM_SERVICE_ACCOUNT, VAPID_*); a platform whose variables are missing answers `not-configured`.
import { apnsFetch, createPush, pushFromEnv, type Device } from "direct-push/node";

const push = createPush(pushFromEnv(process.env));
const devices: Device[] = process.argv.slice(2).map((token) => ({ platform: "fcm", token }));

const results = await push.send(devices, {
  title: "Your order is on its way",
  body: "It left the warehouse at 10:42.",
  data: { orderId: 1234 },          // to FCM as the string "1234": its data takes strings only
  collapseId: "order-1234",         // a newer push about this order replaces this one
});

for (const r of results) {
  if (r.ok) console.log("sent", r.id);
  else if (r.dead) console.log("gone: delete this device", r.reason);
  else if (r.retryable) console.log(`try again in ${r.retryAfter ?? 60} s`, r.reason);
  else if (r.config) console.log("our side is wrong: a key, the project", r.reason);
  else console.log("not sent", r.reason);   // skipped (not-configured), or a message too large
}

// Its idle connection lets the process exit anyway; this closes it now.
await apnsFetch.close();
