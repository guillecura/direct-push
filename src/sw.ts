/**
 * The service worker's half of Web Push: show what arrives, open the page a tap leads to, and keep the subscription
 * when the browser replaces it.
 *
 * ```js
 * // sw.js, bundled or registered as a module worker ({ type: "module" })
 * import { onNotificationClick, onPush, onSubscriptionChange } from "direct-push/sw";
 *
 * self.addEventListener("push", (event) => onPush(event, { defaultTitle: "Acme", icon: "/icon-192.png" }));
 * self.addEventListener("notificationclick", (event) => onNotificationClick(event));
 * ```
 *
 * What arrives is the JSON `webPayload` makes on the server (`{ title, body, data, url, tag, icon, … }`); `data.url`
 * is the page a tap opens, and the notification keeps `data` for the tap handler, which gets nothing else.
 *
 * This file imports nothing at runtime, so its built copy (`dist/sw.js`) also works served as it is, imported by a
 * module worker with no bundler. Its types are written out here instead of taken from TypeScript's WebWorker library,
 * so it compiles in a project that has only the DOM one (the two can't be loaded together); the real `PushEvent`,
 * `NotificationEvent`, `PushSubscriptionChangeEvent` and `ServiceWorkerGlobalScope` fit them.
 */

import type { Device, WebPayload } from "./message.ts";

/** A browser's subscription, as a server stores it. */
export type WebDevice = Extract<Device, { platform: "web" }>;

/** What this reads of a `PushSubscription`. */
export interface SubscriptionLike {
  readonly endpoint: string;
  readonly options?: { readonly applicationServerKey: ArrayBuffer | null } | null;
  getKey?(name: "p256dh" | "auth"): ArrayBuffer | null;
  toJSON(): { keys?: Record<string, string> };
}

/** What this reads of a `PushEvent`. */
export interface PushEventLike {
  readonly data: { json(): unknown; text(): string } | null;
  waitUntil(promise: Promise<unknown>): void;
}

/** What this reads of a `NotificationEvent`. */
export interface NotificationEventLike {
  readonly notification: { readonly data: unknown; close(): void };
  /** The action button tapped; empty for the notification itself. */
  readonly action?: string;
  waitUntil(promise: Promise<unknown>): void;
}

/** What this reads of a `PushSubscriptionChangeEvent`. */
export interface SubscriptionChangeEventLike {
  readonly oldSubscription?: SubscriptionLike | null;
  readonly newSubscription?: SubscriptionLike | null;
  waitUntil(promise: Promise<unknown>): void;
}

/** A window a tap can bring forward: what this reads of a `WindowClient`. */
export interface WindowLike {
  readonly url: string;
  readonly focused?: boolean;
  readonly visibilityState?: string;
  focus(): Promise<unknown>;
  /** Missing in browsers without it; rejects for a window this worker doesn't control. */
  navigate?(url: string): Promise<unknown>;
}

/** What this reads of the worker's global scope (`self`). */
export interface WorkerScope {
  readonly location: { readonly origin: string; readonly hostname: string };
  readonly registration: {
    readonly scope: string;
    showNotification(title: string, options?: NotificationShown): Promise<void>;
    readonly pushManager: {
      subscribe(options: { userVisibleOnly: boolean; applicationServerKey: BufferSource }): Promise<SubscriptionLike>;
    };
  };
  readonly clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly WindowLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  readonly navigator?: { setAppBadge?(contents?: number): Promise<void>; clearAppBadge?(): Promise<void> };
}

/** Read when an event comes, not when this loads: the worker's `self`. */
const scope = () => globalThis as unknown as WorkerScope;

// MARK: Push

export interface ShowOptions {
  /** The title when a push has none, as a notification must have one: the app's name. The site's host otherwise. */
  defaultTitle?: string;
  /** The notification's icon, for pushes that don't name one. */
  icon?: string;
  /** The small monochrome image Android shows in the status bar, for pushes that don't name one. */
  badge?: string;
}

/** The options `showNotification` gets: TypeScript's `NotificationOptions` and the ones it leaves out (image, actions, renotify). */
export interface NotificationShown {
  body?: string;
  /** The payload's `data`, with its `url`: all a tap handler gets. */
  data: Record<string, unknown>;
  tag?: string;
  renotify?: boolean;
  icon?: string;
  badge?: string;
  image?: string;
  silent?: boolean;
  requireInteraction?: boolean;
  actions?: unknown[];
}

/**
 * Shows the push. Every push must show something: Chrome shows its own "updated in the background" note for one that
 * doesn't, and Safari takes away the subscription of a site that keeps doing it. So a push with no title gets the
 * default one, and one that isn't JSON (a test from the browser's developer tools) shows its text.
 *
 * Returns what it passed to `event.waitUntil`.
 */
export function onPush(event: PushEventLike, options: ShowOptions = {}): Promise<void> {
  const payload = readPush(event.data);
  const self = scope();
  const shown = notificationFor(payload, options, self.location?.hostname ?? "");
  const done = Promise.all([
    self.registration.showNotification(shown.title, shown.options),
    appBadge(self, payload.appBadge),
  ]).then(() => undefined);
  event.waitUntil(done);
  return done;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : undefined);
const flag = (v: unknown) => (typeof v === "boolean" ? v : undefined);

/**
 * A push's payload, whatever came: the JSON object the server sent, with each field only when it has the right type
 * (anything else could make `showNotification` throw, and the push show nothing); text that isn't JSON as the body.
 */
export function readPush(data: PushEventLike["data"]): WebPayload {
  if (!data) return {};
  let raw: unknown;
  try {
    raw = data.json();
  } catch {
    let body = "";
    try {
      body = data.text();
    } catch {}
    return body ? { body } : {};
  }
  if (typeof raw === "string") return raw ? { body: raw } : {};
  if (!isObject(raw)) return {};
  const payload: WebPayload = {
    title: text(raw.title),
    body: text(raw.body),
    data: isObject(raw.data) ? raw.data : undefined,
    url: text(raw.url),
    tag: text(raw.tag),
    icon: text(raw.icon),
    badge: text(raw.badge),
    image: text(raw.image),
    appBadge: typeof raw.appBadge === "number" && Number.isFinite(raw.appBadge) && raw.appBadge >= 0 ? raw.appBadge : undefined,
    silent: flag(raw.silent),
    requireInteraction: flag(raw.requireInteraction),
    actions: Array.isArray(raw.actions) ? raw.actions : undefined,
  };
  for (const key of Object.keys(payload) as (keyof WebPayload)[]) if (payload[key] === undefined) delete payload[key];
  return payload;
}

/** The title and options a payload shows with. */
export function notificationFor(
  payload: WebPayload,
  options: ShowOptions = {},
  fallbackTitle = "",
): { title: string; options: NotificationShown } {
  const data: Record<string, unknown> = { ...payload.data };
  if (payload.url && typeof data.url !== "string") data.url = payload.url;
  const shown: NotificationShown = { data };
  if (payload.body) shown.body = payload.body;
  if (payload.tag) {
    shown.tag = payload.tag;
    // A newer push with the same tag replaces the older one; without this the replacement arrives without a sound,
    // where APNs and FCM alert again. Only with a tag: Chrome throws for renotify without one.
    if (!payload.silent) shown.renotify = true;
  }
  const icon = payload.icon ?? options.icon;
  const badge = payload.badge ?? options.badge;
  if (icon) shown.icon = icon;
  if (badge) shown.badge = badge;
  if (payload.image) shown.image = payload.image;
  if (payload.silent) shown.silent = true;
  if (payload.requireInteraction) shown.requireInteraction = true;
  if (payload.actions?.length) shown.actions = payload.actions;
  return { title: payload.title || options.defaultTitle || fallbackTitle, options: shown };
}

/**
 * The app icon's count (Chrome and Edge for installed apps, Safari for Home Screen ones). Best effort: a browser
 * without it, or one that refuses, still shows the notification.
 */
async function appBadge(self: WorkerScope, count: number | undefined): Promise<void> {
  if (count === undefined) return;
  const nav = self.navigator;
  try {
    if (count === 0 && nav?.clearAppBadge) await nav.clearAppBadge();
    else await nav?.setAppBadge?.(count);
  } catch {}
}

// MARK: Tap

export interface ClickOptions {
  /**
   * The page a tap opens, from the notification's data and the action button tapped (empty for the notification
   * itself). `data.url` unless given; the worker's scope (the app's start) when there is none.
   */
  url?: (data: Record<string, unknown>, action: string) => string | URL | null | undefined;
}

/**
 * Opens the page a tapped notification leads to: a window already on it is brought forward, else one of the app's
 * windows is brought forward and taken there, else a new window opens on it.
 *
 * Returns what it passed to `event.waitUntil`.
 */
export function onNotificationClick(event: NotificationEventLike, options: ClickOptions = {}): Promise<void> {
  event.notification.close();
  const self = scope();
  const data = isObject(event.notification.data) ? event.notification.data : {};
  const target = options.url ? options.url(data, event.action ?? "") : data.url;
  const done = openPage(self, pageUrl(self, target));
  event.waitUntil(done);
  return done;
}

/** The worker's scope: where the app starts. */
function start(self: WorkerScope): string {
  return self.registration?.scope || `${self.location.origin}/`;
}

/** An absolute http(s) URL, relative ones read against the scope; anything else (a `javascript:` one) is the scope. */
function pageUrl(self: WorkerScope, target: unknown): string {
  const base = start(self);
  if (!(typeof target === "string" || target instanceof URL) || String(target) === "") return base;
  try {
    const url = new URL(target, base);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : base;
  } catch {
    return base;
  }
}

async function openPage(self: WorkerScope, url: string): Promise<void> {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const exact = windows.find((w) => w.url === url);
  if (exact) {
    await exact.focus();
    return;
  }
  // Another site's page opens on its own: one of the app's windows is never taken away from it.
  if (new URL(url).origin === self.location.origin) {
    const scopeUrl = start(self);
    const rank = (w: WindowLike) =>
      (w.url.startsWith(scopeUrl) ? 4 : 0) + (w.focused ? 2 : 0) + (w.visibilityState === "visible" ? 1 : 0);
    const ours = windows
      .filter((w) => sameOrigin(w.url, self.location.origin))
      .sort((a, b) => rank(b) - rank(a))[0];
    if (ours) {
      // Focus first, while the tap still allows it. navigate() rejects for a window this worker doesn't control (one
      // opened before it took over), and a browser without it has none: the page opens in a new window then.
      await ours.focus().catch(() => undefined);
      const moved = ours.navigate ? await ours.navigate(url).then(() => true, () => false) : false;
      if (!moved) await self.clients.openWindow(url);
      return;
    }
  }
  await self.clients.openWindow(url);
}

function sameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

// MARK: Subscription change

export interface SubscriptionChangeOptions {
  /** The app's VAPID public key, to subscribe again with. The old subscription's key when not given. */
  vapidPublicKey?: string;
  /**
   * Stores the new subscription, and drops the old endpoint when the browser says which: the worker has no page and
   * no session, so how is the app's to say, e.g. `register(url, device, { headers })` from `direct-push/web` with a
   * token the worker can read.
   */
  save(device: WebDevice, previousEndpoint: string | null): unknown;
}

/**
 * Keeps this browser receiving when its subscription is replaced (Firefox does it when its push service rotates an
 * endpoint, and the old one starts answering 410): subscribes again unless the browser already has, and hands the new
 * subscription to `save`. Without it the server deletes the old endpoint on the next send, and the browser receives
 * nothing until a page subscribes again.
 *
 * Returns what it passed to `event.waitUntil`.
 */
export function onSubscriptionChange(event: SubscriptionChangeEventLike, options: SubscriptionChangeOptions): Promise<void> {
  const done = (async () => {
    const old = event.oldSubscription ?? null;
    let subscription = event.newSubscription ?? null;
    if (!subscription) {
      const key = options.vapidPublicKey ? fromBase64(options.vapidPublicKey) : (old?.options?.applicationServerKey ?? null);
      if (!key) throw new Error("direct-push/sw: no key to subscribe again with: pass vapidPublicKey");
      subscription = await scope().registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    }
    const device = deviceOf(subscription);
    const previous = old && old.endpoint !== device.endpoint ? old.endpoint : null;
    await options.save(device, previous);
  })();
  event.waitUntil(done);
  return done;
}

// MARK: Subscriptions

/**
 * A subscription as a `Device`: its endpoint and its two keys in base64url. `toJSON()` has them so in every browser
 * that follows the spec to the letter; they are normalised anyway (an older Edge wrote plain base64), and read from
 * `getKey()` when `toJSON()` has none.
 */
export function deviceOf(subscription: SubscriptionLike): WebDevice {
  const keys = subscription.toJSON().keys ?? {};
  const read = (name: "p256dh" | "auth") => {
    const given = keys[name];
    if (given) return given.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const raw = subscription.getKey?.(name);
    return raw ? b64url(new Uint8Array(raw)) : "";
  };
  const p256dh = read("p256dh");
  const auth = read("auth");
  if (!p256dh || !auth) throw new Error("direct-push: the subscription has no keys, so nothing can be sent to it");
  return { platform: "web", endpoint: subscription.endpoint, p256dh, auth };
}

// Here rather than imported from the package's base64 module, so this file stays one file. The keys are 65 and 16
// bytes: no chunking needed.
function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.trim().replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}
