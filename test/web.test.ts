import { test } from "node:test";
import assert from "node:assert/strict";
import {
  RegisterError,
  SubscribeError,
  current,
  devices,
  permission,
  register,
  setEnabled,
  stale,
  subscribe,
  unregister,
  unsubscribe,
} from "../src/web.ts";
import { fromB64url } from "../src/senders/base64.ts";
import {
  CHROME,
  FakeRegistration,
  FakeWorker,
  IPAD_AS_MAC,
  IPHONE_SAFARI,
  KEY,
  OTHER_KEY,
  browser,
  type BrowserOptions,
} from "./browser.ts";
import { fakeFetch, json } from "./fixtures.ts";

/** Runs `fn` in a fake browser, and takes it away after. */
async function inBrowser(o: BrowserOptions, fn: (b: ReturnType<typeof browser>) => Promise<void>) {
  const b = browser(o);
  try {
    await fn(b);
  } finally {
    b.restore();
  }
}

const rejectsWith = (reason: string) => (error: unknown) => error instanceof SubscribeError && error.reason === reason;

test("no browser (server rendering): unsupported, no device, and nothing throws", async () => {
  assert.equal(typeof (globalThis as { PushManager?: unknown }).PushManager, "undefined");
  assert.equal(permission(), "unsupported");
  assert.equal(await current({ vapidPublicKey: KEY }), null);
  assert.equal(await unsubscribe(), null);
  assert.equal(await stale(), null);
  await assert.rejects(subscribe({ vapidPublicKey: KEY }), rejectsWith("unsupported"));
});

test("permission: the browser's own answer where it has Web Push", async () => {
  for (const p of ["default", "granted", "denied"] as const) {
    await inBrowser({ permission: p }, async () => assert.equal(permission(), p));
  }
});

test("permission: an iPhone or iPad in a Safari tab says home-screen; old iOS opened from the Home Screen, unsupported", async () => {
  await inBrowser({ push: false, userAgent: IPHONE_SAFARI }, async () => assert.equal(permission(), "home-screen"));
  // iPadOS asks for desktop sites with a Mac's user agent: the touch screen gives it away.
  await inBrowser({ push: false, userAgent: IPAD_AS_MAC, maxTouchPoints: 5 }, async () => assert.equal(permission(), "home-screen"));
  await inBrowser({ push: false, userAgent: IPAD_AS_MAC, maxTouchPoints: 0 }, async () => assert.equal(permission(), "unsupported"));
  await inBrowser({ push: false, userAgent: IPHONE_SAFARI, standalone: true }, async () => assert.equal(permission(), "unsupported"));
  await inBrowser({ push: false, userAgent: CHROME }, async () => assert.equal(permission(), "unsupported"));
  // iOS 16.4 and later from the Home Screen: a browser like any other.
  await inBrowser({ userAgent: IPHONE_SAFARI, standalone: true, permission: "default" }, async () => assert.equal(permission(), "default"));
});

test("subscribe: asks before awaiting anything (Safari prompts only inside the tap), subscribes with the key's bytes, and gives the device", async () => {
  await inBrowser({ permission: "default", answer: "granted" }, async (b) => {
    const pending = subscribe({ vapidPublicKey: KEY });
    assert.equal(b.asked.length, 1, "asked in the same turn as the tap");
    const device = await pending;

    const sub = b.registration.pushManager.subscription!;
    assert.deepEqual(device, { platform: "web", endpoint: sub.endpoint, p256dh: sub.device.p256dh, auth: sub.device.auth });
    assert.match(device.p256dh, /^[A-Za-z0-9_-]{87}$/);
    assert.match(device.auth, /^[A-Za-z0-9_-]{22}$/);
    assert.equal(b.registration.pushManager.calls.length, 1);
    assert.equal(b.registration.pushManager.calls[0]!.userVisibleOnly, true);
    assert.deepEqual(b.registration.pushManager.calls[0]!.key, fromB64url(KEY));
    assert.equal(b.items.get("direct-push:endpoint"), device.endpoint);
  });
});

test("subscribe: no prompt once granted; the same subscription again for the same key", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const first = await subscribe({ vapidPublicKey: KEY });
    const again = await subscribe({ vapidPublicKey: KEY });
    assert.deepEqual(again, first);
    assert.equal(b.asked.length, 0);
    assert.equal(b.registration.pushManager.calls.length, 1, "the one already there is given back as is");
  });
});

test("subscribe: blocked or dismissed gives no device and says which; blocked doesn't prompt", async () => {
  await inBrowser({ permission: "denied" }, async (b) => {
    await assert.rejects(subscribe({ vapidPublicKey: KEY }), rejectsWith("denied"));
    assert.equal(b.asked.length, 0);
    assert.equal(b.registration.pushManager.calls.length, 0);
  });
  await inBrowser({ permission: "default", answer: "denied" }, async (b) => {
    await assert.rejects(subscribe({ vapidPublicKey: KEY }), rejectsWith("denied"));
    assert.equal(b.registration.pushManager.subscription, null);
  });
  await inBrowser({ permission: "default", answer: "default" }, async () => {
    await assert.rejects(subscribe({ vapidPublicKey: KEY }), rejectsWith("dismissed"));
  });
});

test("subscribe: an iPhone in a Safari tab is told to add the site to the Home Screen, without a prompt", async () => {
  await inBrowser({ push: false, userAgent: IPHONE_SAFARI }, async (b) => {
    await assert.rejects(subscribe({ vapidPublicKey: KEY }), (error: unknown) => {
      assert.ok(error instanceof SubscribeError);
      assert.equal(error.reason, "home-screen");
      assert.match(error.message, /Home Screen/);
      return true;
    });
    assert.equal(b.asked.length, 0);
  });
});

test("subscribe: a key that isn't a VAPID public key is a TypeError, before any prompt", async () => {
  await inBrowser({ permission: "default" }, async (b) => {
    for (const bad of ["", "not base64!", "BP4z9KsN6nGRTbVYI", "-----BEGIN PRIVATE KEY-----"]) {
      await assert.rejects(subscribe({ vapidPublicKey: bad }), TypeError);
    }
    // A private key (32 bytes) by mistake.
    await assert.rejects(subscribe({ vapidPublicKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" }), TypeError);
    assert.equal(b.asked.length, 0);
  });
});

test("subscribe: a new VAPID key replaces the subscription made with the old one (the browser refuses a second)", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const old = await subscribe({ vapidPublicKey: OTHER_KEY });
    const oldSub = b.registration.pushManager.subscription!;
    const device = await subscribe({ vapidPublicKey: KEY });
    assert.equal(oldSub.unsubscribed, true);
    assert.notEqual(device.endpoint, old.endpoint);
    assert.deepEqual(b.registration.pushManager.subscription!.key, fromB64url(KEY));
  });
});

test("subscribe: a browser that doesn't say a subscription's key: asked anyway, and on InvalidStateError the old one goes and it tries once more", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const manager = b.registration.pushManager;
    manager.reportsKey = false;
    const first = await subscribe({ vapidPublicKey: KEY });
    // Same key: the browser gives the same subscription back.
    assert.deepEqual(await subscribe({ vapidPublicKey: KEY }), first);
    assert.equal(manager.calls.length, 2);
    // Another key: refused, then replaced.
    const firstSub = manager.subscription!;
    const second = await subscribe({ vapidPublicKey: OTHER_KEY });
    assert.equal(firstSub.unsubscribed, true);
    assert.notEqual(second.endpoint, first.endpoint);
    assert.equal(manager.calls.length, 4);
  });
});

test("subscribe: an expired subscription is replaced", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const first = await subscribe({ vapidPublicKey: KEY });
    const sub = b.registration.pushManager.subscription!;
    sub.expirationTime = Date.now() - 1000;
    assert.equal(await current({ vapidPublicKey: KEY }), null);
    const second = await subscribe({ vapidPublicKey: KEY });
    assert.equal(sub.unsubscribed, true);
    assert.notEqual(second.endpoint, first.endpoint);
  });
});

test("subscribe: registers the worker's script when given, and waits for it to be active (Chrome won't subscribe before)", async () => {
  await inBrowser({ permission: "granted", registration: "none" }, async (b) => {
    const device = await subscribe({ vapidPublicKey: KEY, serviceWorker: { url: "/sw.js", type: "module", scope: "/" } });
    assert.deepEqual(b.container.registered, [{ url: "/sw.js", options: { type: "module", scope: "/" } }]);
    assert.equal(b.registration.active?.state, "activated");
    assert.equal(device.endpoint, b.registration.pushManager.subscription!.endpoint);
  });
  await inBrowser({ permission: "granted", registration: "none" }, async (b) => {
    await subscribe({ vapidPublicKey: KEY, serviceWorker: "/sw.js" });
    assert.deepEqual(b.container.registered, [{ url: "/sw.js", options: {} }]);
  });
  // One still installing (the page's first load) is waited for too.
  await inBrowser({ permission: "granted", registration: "installing" }, async (b) => {
    setTimeout(() => b.registration.installing!.become("activated"), 5);
    await subscribe({ vapidPublicKey: KEY });
    assert.equal(b.registration.pushManager.calls.length, 1);
  });
});

test("subscribe: no worker to subscribe through, or one that fails to install, says no-service-worker", async () => {
  await inBrowser({ permission: "granted", registration: "none" }, async () => {
    await assert.rejects(subscribe({ vapidPublicKey: KEY }), rejectsWith("no-service-worker"));
  });
  await inBrowser({ permission: "granted", registration: "none", install: "redundant" }, async (b) => {
    await assert.rejects(subscribe({ vapidPublicKey: KEY, serviceWorker: "/sw.js" }), rejectsWith("no-service-worker"));
    assert.equal(b.registration.pushManager.calls.length, 0);
  });
});

test("subscribe: a registration passed in is used as is, not the page's", async () => {
  await inBrowser({ permission: "granted", registration: "none" }, async (b) => {
    const own = new FakeRegistration("https://app.example/app/");
    own.active = new FakeWorker(own, "activated");
    const device = await subscribe({ vapidPublicKey: KEY, registration: own as unknown as ServiceWorkerRegistration });
    assert.equal(device.endpoint, own.pushManager.subscription!.endpoint);
    assert.equal(b.container.registered.length, 0);
  });
});

test("current: the device when this browser can receive; null without permission, a subscription, or with another key", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    assert.equal(await current(), null, "no subscription yet");
    const device = await subscribe({ vapidPublicKey: KEY });
    b.items.clear();
    assert.deepEqual(await current(), device);
    assert.deepEqual(await current({ vapidPublicKey: KEY }), device);
    assert.equal(b.items.get("direct-push:endpoint"), device.endpoint, "remembered for stale()");
    assert.equal(await current({ vapidPublicKey: OTHER_KEY }), null, "made with another key: can't be sent to");
    b.setPermission("denied");
    assert.equal(await current(), null);
    b.setPermission("default");
    assert.equal(await current(), null);
  });
});

test("current: keys an older browser wrote in plain base64 come out base64url", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const device = await subscribe({ vapidPublicKey: KEY });
    b.registration.pushManager.subscription!.plainBase64 = true;
    assert.deepEqual(await current(), device);
  });
});

test("unsubscribe: drops the subscription and gives the device it was; null when there was none", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const device = await subscribe({ vapidPublicKey: KEY });
    const sub = b.registration.pushManager.subscription!;
    assert.deepEqual(await unsubscribe(), device);
    assert.equal(sub.unsubscribed, true);
    assert.equal(b.items.has("direct-push:endpoint"), false);
    assert.equal(await unsubscribe(), null);
    assert.equal(await current(), null);
  });
});

test("stale: the endpoint to drop once notifications are blocked here (the browser drops the subscription without a word), given once", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const device = await subscribe({ vapidPublicKey: KEY });
    assert.equal(await stale(), null, "still the one that receives");
    // Blocked in the browser's settings: the subscription goes with it.
    b.setPermission("denied");
    b.registration.pushManager.subscription = null;
    assert.equal(await stale(), device.endpoint);
    assert.equal(await stale(), null, "forgotten once given");
  });
});

test("stale: a subscription the browser replaced gives the old endpoint, and the new one is remembered", async () => {
  await inBrowser({ permission: "granted" }, async (b) => {
    const old = await subscribe({ vapidPublicKey: KEY });
    b.registration.pushManager.subscription = null;
    const now = await subscribe({ vapidPublicKey: KEY });
    b.items.set("direct-push:endpoint", old.endpoint);
    assert.equal(await stale(), old.endpoint);
    assert.equal(b.items.get("direct-push:endpoint"), now.endpoint);
    assert.equal(await stale(), null);
  });
});

test("storage that throws (private modes) changes nothing but stale()", async () => {
  await inBrowser({ permission: "granted", storageThrows: true }, async () => {
    const device = await subscribe({ vapidPublicKey: KEY });
    assert.deepEqual(await current(), device);
    assert.equal(await stale(), null);
    assert.deepEqual(await unsubscribe(), device);
  });
});

test("register: POSTs the device as JSON with the caller's headers and locale; unregister sends { token } in a DELETE", async () => {
  const net = fakeFetch(() => json({ ok: true }));
  const device = { platform: "web" as const, endpoint: "https://push.example/send/1", p256dh: "p", auth: "a" };
  const res = await register("https://api.example/push/devices", device, {
    headers: { authorization: "Bearer t" },
    locale: "es",
    fetch: net.fetch,
  });
  assert.equal(res.status, 200);
  await register(new URL("https://api.example/push/devices"), device, { method: "PUT", fetch: net.fetch, credentials: "include" });
  await unregister("https://api.example/push/devices", device, { headers: new Headers({ authorization: "Bearer t" }), fetch: net.fetch });
  await unregister("https://api.example/push/devices", "https://push.example/send/old", { fetch: net.fetch });
  await unregister("https://api.example/push/devices", { platform: "apns", token: "ab".repeat(32) }, { fetch: net.fetch });

  const [post, put, del, delEndpoint, delApns] = net.calls;
  assert.deepEqual(
    [post!.method, post!.url, post!.headers["content-type"], post!.headers.authorization],
    ["POST", "https://api.example/push/devices", "application/json", "Bearer t"],
  );
  assert.deepEqual(post!.json, { ...device, locale: "es" });
  assert.deepEqual([put!.method, put!.json], ["PUT", device]);
  assert.deepEqual([del!.method, del!.json, del!.headers.authorization], ["DELETE", { token: device.endpoint }, "Bearer t"]);
  assert.deepEqual(delEndpoint!.json, { token: "https://push.example/send/old" });
  assert.deepEqual(delApns!.json, { token: "ab".repeat(32) });
});

test("register: a server that says no is a RegisterError with its status and body", async () => {
  const net = fakeFetch(() => json({ error: "unauthorized" }, 401));
  const device = { platform: "web" as const, endpoint: "https://push.example/send/1", p256dh: "p", auth: "a" };
  await assert.rejects(register("https://api.example/push/devices", device, { fetch: net.fetch }), (error: unknown) => {
    assert.ok(error instanceof RegisterError);
    assert.equal(error.status, 401);
    assert.match(error.body, /unauthorized/);
    assert.match(error.message, /^POST https:\/\/api\.example\/push\/devices: 401/);
    return true;
  });
});

test("register: uses the global fetch when none is given", async () => {
  const real = globalThis.fetch;
  const net = fakeFetch(() => new Response(null, { status: 204 }));
  globalThis.fetch = net.fetch;
  try {
    const res = await register("https://api.example/push/devices", { platform: "fcm", token: "t" });
    assert.equal(res.status, 204);
    assert.deepEqual(net.calls[0]!.json, { platform: "fcm", token: "t" });
  } finally {
    globalThis.fetch = real;
  }
});

test("register: enabled goes in the body when given; setEnabled flips it; unregister with onlyEnabled says so", async () => {
  const net = fakeFetch(() => json({ ok: true }));
  const device = { platform: "web" as const, endpoint: "https://push.example/send/1", p256dh: "p", auth: "a" };
  await register("https://api.example/push/devices", device, { locale: "es", enabled: false, fetch: net.fetch });
  await setEnabled("https://api.example/push/devices", device, true, { fetch: net.fetch });
  await unregister("https://api.example/push/devices", device, { onlyEnabled: true, fetch: net.fetch });
  const [off, on, del] = net.calls;
  assert.deepEqual(off!.json, { ...device, locale: "es", enabled: false });
  assert.deepEqual([on!.method, on!.json], ["POST", { ...device, enabled: true }]);
  assert.deepEqual([del!.method, del!.json], ["DELETE", { token: device.endpoint, onlyEnabled: true }]);
});

test("devices: GETs the account's devices with the caller's headers, no body", async () => {
  const listed = [
    { id: "1", platform: "web", token: "https://push.example/send/1", env: null, locale: "es", enabled: true, createdAt: 1, updatedAt: 2 },
    { id: "2", platform: "apns", token: "ab".repeat(32), env: "production", locale: null, enabled: false, createdAt: 3, updatedAt: 4 },
  ];
  const net = fakeFetch(() => json({ devices: listed }));
  assert.deepEqual(await devices("https://api.example/push/devices", { headers: { authorization: "Bearer t" }, fetch: net.fetch }), listed);
  const [get] = net.calls;
  assert.deepEqual([get!.method, get!.body, get!.headers.authorization, get!.headers["content-type"]], ["GET", null, "Bearer t", undefined]);
  await assert.rejects(devices("https://api.example/push/devices", { fetch: fakeFetch(() => json({ error: "unauthorized" }, 401)).fetch }), RegisterError);
});
