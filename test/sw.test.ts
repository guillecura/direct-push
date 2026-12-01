import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deviceOf,
  notificationFor,
  onNotificationClick,
  onPush,
  onSubscriptionChange,
  readPush,
} from "../src/sw.ts";
import { webPayload, webPush } from "../src/index.ts";
import { fromB64url } from "../src/senders/base64.ts";
import { FakePushManager, FakeWindow, KEY, OTHER_KEY, event, pushData, serviceWorker, tapped, type WorkerOptions } from "./browser.ts";
import { decrypt, fakeFetch, vapid } from "./fixtures.ts";

/** Runs `fn` in a fake service worker, and takes it away after. */
async function inWorker(o: WorkerOptions, fn: (w: ReturnType<typeof serviceWorker>) => Promise<void>) {
  const w = serviceWorker(o);
  try {
    await fn(w);
  } finally {
    w.restore();
  }
}

const push = (body: string | null) => event({ data: body === null ? null : pushData(body) });

test("onPush: shows the payload the server makes, waits on it, and keeps the data (with the url) for the tap", async () => {
  await inWorker({}, async (w) => {
    const payload = webPayload({
      title: "Café ☕",
      body: "José commented: ¡qué bueno! 👍",
      data: { type: "comment", post_id: "p1" },
      url: "/posts/p1?comment=c1",
      collapseId: "post-p1",
      image: "https://cdn.example/car.jpg",
      web: { icon: "/icons/car.png", requireInteraction: true, actions: [{ action: "snooze", title: "Later" }] },
    });
    const e = push(JSON.stringify(payload));
    const done = onPush(e, { defaultTitle: "Acme", icon: "/icon-192.png", badge: "/badge.png" });
    assert.equal(e.waited.length, 1, "waitUntil, in the same turn as the event");
    assert.equal(e.waited[0], done);
    await done;
    assert.deepEqual(w.shown, [
      {
        title: "Café ☕",
        options: {
          body: "José commented: ¡qué bueno! 👍",
          data: { type: "comment", post_id: "p1", url: "/posts/p1?comment=c1" },
          tag: "post-p1",
          renotify: true,
          icon: "/icons/car.png",
          badge: "/badge.png",
          image: "https://cdn.example/car.jpg",
          requireInteraction: true,
          actions: [{ action: "snooze", title: "Later" }],
        },
      },
    ]);
  });
});

test("onPush: a push with no title gets the default one, else the site's host; one that isn't JSON shows its text", async () => {
  await inWorker({}, async (w) => {
    await onPush(push(JSON.stringify({ body: "Hola" })), { defaultTitle: "Acme" });
    await onPush(push(JSON.stringify({ body: "Hola" })));
    await onPush(push("Test push from DevTools"), { defaultTitle: "Acme" });
    await onPush(push(null), { defaultTitle: "Acme" });
    await onPush(push("[1,2]"), { defaultTitle: "Acme" });
    assert.deepEqual(
      w.shown.map((s) => [s.title, s.options.body]),
      [
        ["Acme", "Hola"],
        ["app.example", "Hola"],
        ["Acme", "Test push from DevTools"],
        ["Acme", undefined],
        ["Acme", undefined],
      ],
    );
  });
});

test("readPush: fields of the wrong type are left out, so showNotification never throws for them", () => {
  const read = readPush(
    pushData(
      JSON.stringify({ title: 3, body: "ok", data: "x", tag: null, actions: "no", silent: "yes", appBadge: -1, requireInteraction: true, icon: "/i.png" }),
    ),
  );
  assert.deepEqual(read, { body: "ok", requireInteraction: true, icon: "/i.png" });
  assert.deepEqual(readPush(pushData('"just a string"')), { body: "just a string" });
  assert.deepEqual(readPush(pushData("")), {});
  assert.deepEqual(readPush(null), {});
});

test("notificationFor: a quiet push (sound: null) is silent and replaces without renotify; the payload's icon wins over the default", () => {
  const quiet = notificationFor(webPayload({ title: "t", sound: null, collapseId: "c" }), { icon: "/default.png" });
  assert.deepEqual(quiet, { title: "t", options: { data: {}, tag: "c", icon: "/default.png", silent: true } });
  const own = notificationFor({ title: "t", icon: "/own.png", data: { url: "/kept" }, url: "/other" }, { icon: "/default.png" });
  assert.equal(own.options.icon, "/own.png");
  assert.equal(own.options.data.url, "/kept", "data.url, when the payload has one, is what the tap opens");
  assert.equal("renotify" in own.options, false, "no renotify without a tag (Chrome throws)");
});

test("onPush: sets the app icon's count, clears it at 0, and a browser that refuses still shows the notification", async () => {
  await inWorker({ badge: true }, async (w) => {
    await onPush(push(JSON.stringify(webPayload({ title: "3 nuevas", badge: 3 }))));
    await onPush(push(JSON.stringify(webPayload({ title: "Al día", badge: 0 }))));
    await onPush(push(JSON.stringify(webPayload({ title: "Sin badge" }))));
    assert.deepEqual(w.badges, [3, "cleared"]);
    assert.equal(w.shown.length, 3);
  });
  await inWorker({ badge: "throws" }, async (w) => {
    await onPush(push(JSON.stringify(webPayload({ title: "3 nuevas", badge: 3 }))));
    assert.equal(w.shown.length, 1);
  });
  // No navigator.setAppBadge at all (Firefox): nothing to do.
  await inWorker({}, async (w) => {
    await onPush(push(JSON.stringify(webPayload({ title: "3 nuevas", badge: 3 }))));
    assert.equal(w.shown.length, 1);
  });
});

test("onNotificationClick: closes it, brings forward a window already on the page", async () => {
  const there = new FakeWindow("https://app.example/posts?id=p1");
  const other = new FakeWindow("https://app.example/", { focused: true });
  await inWorker({ windows: [other, there] }, async (w) => {
    const e = tapped({ url: "/posts?id=p1" });
    const done = onNotificationClick(e);
    assert.equal(e.closed(), true);
    assert.equal(e.waited[0], done);
    await done;
    assert.equal(there.focusCalls, 1);
    assert.equal(other.focusCalls, 0);
    assert.deepEqual(w.opened, []);
  });
});

test("onNotificationClick: else takes one of the app's windows there (the focused, visible one first)", async () => {
  const hidden = new FakeWindow("https://app.example/a");
  const visible = new FakeWindow("https://app.example/b", { visible: true });
  const focused = new FakeWindow("https://app.example/c", { focused: true, visible: true });
  const elsewhere = new FakeWindow("https://other.example/", { focused: true, visible: true });
  await inWorker({ windows: [elsewhere, hidden, visible, focused] }, async (w) => {
    await onNotificationClick(tapped({ url: "/posts?id=p1" }));
    assert.deepEqual(focused.navigations, ["https://app.example/posts?id=p1"]);
    assert.equal(focused.focusCalls, 1);
    assert.deepEqual([hidden.navigations, visible.navigations, elsewhere.navigations], [[], [], []]);
    assert.deepEqual(w.opened, []);
  });
});

test("onNotificationClick: a window the worker doesn't control can't be navigated: a new one opens", async () => {
  const uncontrolled = new FakeWindow("https://app.example/", { controlled: false });
  await inWorker({ windows: [uncontrolled] }, async (w) => {
    await onNotificationClick(tapped({ url: "/parking" }));
    assert.equal(uncontrolled.focusCalls, 1);
    assert.deepEqual(w.opened, ["https://app.example/parking"]);
  });
  // A browser without navigate() at all.
  const old = new FakeWindow("https://app.example/");
  (old as { navigate?: unknown }).navigate = undefined;
  await inWorker({ windows: [old] }, async (w) => {
    await onNotificationClick(tapped({ url: "/parking" }));
    assert.deepEqual(w.opened, ["https://app.example/parking"]);
  });
});

test("onNotificationClick: no window: opens one; nothing to open: the scope; another site: a window of its own; javascript: never", async () => {
  const mine = new FakeWindow("https://app.example/app/home");
  await inWorker({ scope: "https://app.example/app/", windows: [] }, async (w) => {
    await onNotificationClick(tapped({ url: "/invite?token=abc" }));
    await onNotificationClick(tapped({ type: "test" }));
    await onNotificationClick(tapped(null));
    await onNotificationClick(tapped({ url: "settings" }));
    assert.deepEqual(w.opened, [
      "https://app.example/invite?token=abc",
      "https://app.example/app/",
      "https://app.example/app/",
      "https://app.example/app/settings",
    ]);
  });
  await inWorker({ scope: "https://app.example/app/", windows: [mine] }, async (w) => {
    await onNotificationClick(tapped({ url: "https://news.example/story" }));
    await onNotificationClick(tapped({ url: "javascript:alert(1)" }));
    assert.deepEqual(w.opened, ["https://news.example/story"]);
    // The other site's page never took the app's window; the javascript: one went to the scope.
    assert.deepEqual(mine.navigations, ["https://app.example/app/"]);
  });
});

test("onNotificationClick: the app's own route from the data and the action tapped", async () => {
  await inWorker({}, async (w) => {
    const route = (data: Record<string, unknown>, action: string) =>
      action === "settings" ? "/account/notifications" : data.type === "parking_expiry" ? "/parking" : null;
    await onNotificationClick(tapped({ type: "parking_expiry" }), { url: route });
    await onNotificationClick(tapped({ type: "parking_expiry" }, "settings"), { url: route });
    await onNotificationClick(tapped({ type: "unknown", url: "/ignored" }), { url: route });
    assert.deepEqual(w.opened, ["https://app.example/parking", "https://app.example/account/notifications", "https://app.example/"]);
  });
});

test("onSubscriptionChange: the browser's new subscription goes to save, with the old endpoint to drop", async () => {
  await inWorker({}, async () => {
    const manager = new FakePushManager();
    const old = await manager.subscribe({ applicationServerKey: fromB64url(KEY) });
    manager.subscription = null;
    const fresh = await manager.subscribe({ applicationServerKey: fromB64url(KEY) });
    const saved: unknown[] = [];
    const e = event({ oldSubscription: old, newSubscription: fresh });
    await onSubscriptionChange(e, { save: (device, previous) => saved.push([device, previous]) });
    assert.equal(e.waited.length, 1);
    assert.deepEqual(saved, [[fresh.device, old.endpoint]]);
  });
});

test("onSubscriptionChange: none given (Firefox): subscribes again with the app's key, or the old one's", async () => {
  await inWorker({}, async (w) => {
    const saved: [string, string | null][] = [];
    const save = (device: { endpoint: string }, previous: string | null) => {
      saved.push([device.endpoint, previous]);
    };
    await onSubscriptionChange(event({ oldSubscription: null, newSubscription: null }), { vapidPublicKey: KEY, save });
    assert.deepEqual(w.pushManager.calls.map((c) => [c.userVisibleOnly, c.key]), [[true, fromB64url(KEY)]]);
    assert.deepEqual(saved, [[w.pushManager.subscription!.endpoint, null]]);

    const old = w.pushManager.subscription!;
    w.pushManager.subscription = null;
    await onSubscriptionChange(event({ oldSubscription: old, newSubscription: null }), { save });
    assert.deepEqual(w.pushManager.calls[1]!.key, fromB64url(KEY), "the old subscription's key");
    assert.deepEqual(saved[1], [w.pushManager.subscription!.endpoint, old.endpoint]);

    // A rotated key: the app's, not the old one's.
    const older = w.pushManager.subscription!;
    w.pushManager.subscription = null;
    await onSubscriptionChange(event({ oldSubscription: older, newSubscription: null }), { vapidPublicKey: OTHER_KEY, save });
    assert.deepEqual(w.pushManager.calls[2]!.key, fromB64url(OTHER_KEY));
  });
});

test("onSubscriptionChange: no key anywhere is an error the browser logs (waitUntil rejects)", async () => {
  await inWorker({}, async () => {
    const e = event({ oldSubscription: null, newSubscription: null });
    await assert.rejects(onSubscriptionChange(e, { save: () => undefined }), /pass vapidPublicKey/);
    await assert.rejects(e.waited[0]!);
  });
});

test("deviceOf: base64url keys from toJSON, plain base64 normalised, getKey() when toJSON has none", async () => {
  const manager = new FakePushManager();
  const sub = await manager.subscribe({ applicationServerKey: fromB64url(KEY) });
  assert.deepEqual(deviceOf(sub), sub.device);
  sub.plainBase64 = true;
  assert.deepEqual(deviceOf(sub), sub.device);
  const bare = { endpoint: sub.endpoint, toJSON: () => ({}), getKey: (n: "p256dh" | "auth") => sub.getKey(n) };
  assert.deepEqual(deviceOf(bare), sub.device);
  assert.throws(() => deviceOf({ endpoint: sub.endpoint, toJSON: () => ({}) }), /no keys/);
});

test("end to end: a browser's subscription, a message sent to it with webPush, read and shown by the worker, and the tap opens its page", async () => {
  const keys = await vapid();
  const manager = new FakePushManager();
  const sub = await manager.subscribe({ applicationServerKey: fromB64url(keys.keys.publicKey) });
  const device = deviceOf(sub);

  const net = fakeFetch(() => new Response(null, { status: 201 }));
  const result = await webPush({ vapid: keys.keys, fetch: net.fetch }).send(device, {
    title: "Vence el estacionamiento",
    body: "Quedan 10 minutos.",
    data: { type: "parking_expiry", parking_id: 7 },
    url: "/parking",
    collapseId: "parking-7",
  });
  assert.equal(result.ok, true);
  assert.equal(net.calls[0]!.url, sub.endpoint);
  // What the browser decrypts before the worker sees it.
  const read = await decrypt(net.calls[0]!.body as Uint8Array, sub.secret.uaPublic, sub.secret.uaPrivate, sub.secret.auth);

  const app = new FakeWindow("https://app.example/", { visible: true });
  await inWorker({ windows: [app] }, async (w) => {
    await onPush(push(read.text), { defaultTitle: "Acme", icon: "/icon-192.png" });
    const [shown] = w.shown;
    assert.equal(shown!.title, "Vence el estacionamiento");
    assert.deepEqual(shown!.options, {
      body: "Quedan 10 minutos.",
      data: { type: "parking_expiry", parking_id: 7, url: "/parking" },
      tag: "parking-7",
      renotify: true,
      icon: "/icon-192.png",
    });
    await onNotificationClick(tapped(shown!.options.data));
    assert.deepEqual(app.navigations, ["https://app.example/parking"]);
  });
});
