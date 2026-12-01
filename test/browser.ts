/**
 * Just enough of a browser for `direct-push/web` and `direct-push/sw`: a PushManager that behaves as the Push API
 * says (one subscription per worker, refused for another key), a service worker that installs, the Notification
 * permission, storage, and a worker's scope with its windows. Each is put on globalThis and taken off after.
 */
import { fromB64url } from "../src/senders/base64.ts";
import { subscription as keypair } from "./fixtures.ts";

/** Two VAPID public keys (RFC 8291's example keys): valid uncompressed P-256 points. */
export const KEY = "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8";
export const OTHER_KEY = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4";

export const IPHONE_SAFARI =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
export const IPAD_AS_MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";
export const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

let endpoints = 0;

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export class FakeSubscription {
  endpoint: string;
  key: Uint8Array;
  device: { platform: "web"; endpoint: string; p256dh: string; auth: string };
  /** The private half, to read what a server sends to this subscription. */
  secret: { uaPublic: Uint8Array; uaPrivate: Uint8Array; auth: Uint8Array };
  manager: FakePushManager;
  expirationTime: number | null = null;
  unsubscribed = false;
  /** Base64 in toJSON(), as an older Edge wrote it, instead of base64url. */
  plainBase64 = false;

  constructor(manager: FakePushManager, key: Uint8Array, made: Awaited<ReturnType<typeof keypair>>) {
    this.manager = manager;
    this.key = key;
    this.endpoint = made.device.endpoint;
    this.device = made.device;
    this.secret = { uaPublic: made.uaPublic, uaPrivate: made.uaPrivate, auth: made.auth };
  }

  get options() {
    return { applicationServerKey: this.manager.reportsKey ? new Uint8Array(this.key).buffer : null, userVisibleOnly: true };
  }

  getKey(name: "p256dh" | "auth"): ArrayBuffer {
    return fromB64url(this.device[name]).buffer;
  }

  toJSON() {
    const k = (v: string) => (this.plainBase64 ? v.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (v.length % 4)) % 4) : v);
    return { endpoint: this.endpoint, expirationTime: this.expirationTime, keys: { p256dh: k(this.device.p256dh), auth: k(this.device.auth) } };
  }

  async unsubscribe() {
    this.unsubscribed = true;
    if (this.manager.subscription === this) this.manager.subscription = null;
    return true;
  }
}

export class FakePushManager {
  subscription: FakeSubscription | null = null;
  /** Every subscribe() call: the options it got. */
  calls: { userVisibleOnly: boolean | undefined; key: Uint8Array }[] = [];
  /** Whether `options.applicationServerKey` says the key (some browsers give null). */
  reportsKey = true;

  async getSubscription() {
    return this.subscription;
  }

  async subscribe(options: { userVisibleOnly?: boolean; applicationServerKey?: unknown }) {
    const key = new Uint8Array(options.applicationServerKey as Uint8Array);
    this.calls.push({ userVisibleOnly: options.userVisibleOnly, key });
    // As the Push API says: the same key gives the subscription back, another one is refused.
    if (this.subscription) {
      if (!equal(this.subscription.key, key)) {
        throw new DOMException("A subscription with a different application server key already exists.", "InvalidStateError");
      }
      return this.subscription;
    }
    this.subscription = new FakeSubscription(this, key, await keypair(`https://fcm.googleapis.com/fcm/send/${++endpoints}`));
    return this.subscription;
  }
}

export class FakeWorker {
  state: string;
  registration: FakeRegistration;
  listeners = new Set<() => void>();
  constructor(registration: FakeRegistration, state: string) {
    this.registration = registration;
    this.state = state;
  }
  addEventListener(_: string, fn: () => void) {
    this.listeners.add(fn);
  }
  removeEventListener(_: string, fn: () => void) {
    this.listeners.delete(fn);
  }
  become(state: "activating" | "activated" | "redundant") {
    this.state = state;
    if (state === "activating" || state === "activated") {
      this.registration.active = this;
      this.registration.installing = null;
    }
    for (const fn of [...this.listeners]) fn();
  }
}

export class FakeRegistration {
  scope: string;
  pushManager = new FakePushManager();
  active: FakeWorker | null = null;
  installing: FakeWorker | null = null;
  waiting: FakeWorker | null = null;
  constructor(scope = "https://app.example/") {
    this.scope = scope;
  }
}

export interface BrowserOptions {
  userAgent?: string;
  maxTouchPoints?: number;
  /** Opened from the Home Screen. */
  standalone?: boolean;
  /** PushManager and Notification exist (false: a Safari tab on an iPhone). */
  push?: boolean;
  permission?: NotificationPermission;
  /** What the prompt answers. */
  answer?: NotificationPermission;
  /** A registration already there: active, still installing, or none. */
  registration?: "active" | "installing" | "none";
  /** How a worker registered here ends up. */
  install?: "activated" | "redundant";
  /** localStorage throws (Safari's private mode, storage blocked). */
  storageThrows?: boolean;
}

type Saved = [string, PropertyDescriptor | undefined];

function globals() {
  const saved: Saved[] = [];
  return {
    put(name: string, value: unknown) {
      saved.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    },
    restore() {
      for (const [name, was] of saved.reverse()) {
        if (was) Object.defineProperty(globalThis, name, was);
        else delete (globalThis as Record<string, unknown>)[name];
      }
    },
  };
}

/** A page in a browser, on globalThis until `restore()`. */
export function browser(o: BrowserOptions = {}) {
  const g = globals();
  const registration = new FakeRegistration();
  if (o.registration === "installing") registration.installing = new FakeWorker(registration, "installing");
  else if (o.registration !== "none") registration.active = new FakeWorker(registration, "activated");
  const container = {
    current: o.registration === "none" ? (null as FakeRegistration | null) : registration,
    registered: [] as { url: string; options: unknown }[],
    async getRegistration() {
      return container.current ?? undefined;
    },
    async register(url: string | URL, options: unknown) {
      container.registered.push({ url: String(url), options });
      if (container.current) return container.current;
      const made = registration;
      made.installing = new FakeWorker(made, "installing");
      container.current = made;
      setTimeout(() => made.installing?.become(o.install ?? "activated"), 1);
      return made;
    },
  };

  let permission: NotificationPermission = o.permission ?? "default";
  const asked: number[] = [];
  const Notification = {
    get permission() {
      return permission;
    },
    requestPermission() {
      asked.push(Date.now());
      return Promise.resolve().then(() => {
        permission = o.answer ?? "granted";
        return permission;
      });
    },
  };

  const items = new Map<string, string>();
  const storage = {
    getItem: (k: string) => {
      if (o.storageThrows) throw new DOMException("denied", "SecurityError");
      return items.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (o.storageThrows) throw new DOMException("quota", "QuotaExceededError");
      items.set(k, v);
    },
    removeItem: (k: string) => {
      if (o.storageThrows) throw new DOMException("denied", "SecurityError");
      items.delete(k);
    },
  };

  g.put("navigator", {
    userAgent: o.userAgent ?? CHROME,
    maxTouchPoints: o.maxTouchPoints ?? 0,
    language: "es-UY",
    serviceWorker: container,
    ...(o.standalone ? { standalone: true } : {}),
  });
  if (o.push !== false) {
    g.put("PushManager", FakePushManager);
    g.put("Notification", Notification);
  }
  g.put("matchMedia", (query: string) => ({ matches: o.standalone === true && query === "(display-mode: standalone)" }));
  g.put("localStorage", storage);

  return {
    registration,
    container,
    asked,
    items,
    setPermission(p: NotificationPermission) {
      permission = p;
    },
    restore: g.restore,
  };
}

// MARK: The service worker

export class FakeWindow {
  url: string;
  focused: boolean;
  visibilityState: string;
  /** navigate() works only on a window the worker controls. */
  controlled: boolean;
  focusCalls = 0;
  navigations: string[] = [];
  constructor(url: string, o: { focused?: boolean; visible?: boolean; controlled?: boolean } = {}) {
    this.url = url;
    this.focused = o.focused ?? false;
    this.visibilityState = o.visible ? "visible" : "hidden";
    this.controlled = o.controlled ?? true;
  }
  async focus() {
    this.focusCalls += 1;
    this.focused = true;
    return this;
  }
  async navigate(url: string) {
    if (!this.controlled) throw new TypeError("This service worker is not the client's active service worker.");
    this.navigations.push(url);
    this.url = url;
    return this;
  }
}

export interface WorkerOptions {
  origin?: string;
  scope?: string;
  windows?: FakeWindow[];
  /** navigator.setAppBadge exists; "throws" when it refuses. */
  badge?: boolean | "throws";
}

/** A service worker's global scope, on globalThis until `restore()`. */
export function serviceWorker(o: WorkerOptions = {}) {
  const g = globals();
  const origin = o.origin ?? "https://app.example";
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const badges: (number | "cleared")[] = [];
  const pushManager = new FakePushManager();
  const windows = o.windows ?? [];
  g.put("registration", {
    scope: o.scope ?? `${origin}/`,
    pushManager,
    async showNotification(title: string, options: Record<string, unknown> = {}) {
      shown.push({ title, options });
    },
  });
  g.put("clients", {
    async matchAll(query: { type?: string; includeUncontrolled?: boolean }) {
      if (query.type !== "window" || query.includeUncontrolled !== true) throw new Error("expected every window");
      return windows;
    },
    async openWindow(url: string) {
      opened.push(url);
      return null;
    },
  });
  g.put("location", { origin, hostname: new URL(origin).hostname, href: `${origin}/sw.js` });
  if (o.badge) {
    g.put("navigator", {
      async setAppBadge(n?: number) {
        if (o.badge === "throws") throw new DOMException("not allowed", "NotAllowedError");
        badges.push(n ?? 0);
      },
      async clearAppBadge() {
        if (o.badge === "throws") throw new DOMException("not allowed", "NotAllowedError");
        badges.push("cleared");
      },
    });
  }
  return { shown, opened, badges, windows, pushManager, restore: g.restore };
}

/** An extendable event: what it was asked to wait for. */
export function event<T extends object>(fields: T) {
  const waited: Promise<unknown>[] = [];
  return Object.assign(fields, {
    waited,
    waitUntil(p: Promise<unknown>) {
      waited.push(p);
    },
  });
}

/** A push's data, as PushMessageData reads it. */
export function pushData(body: string) {
  return {
    json: () => JSON.parse(body) as unknown,
    text: () => body,
  };
}

/** A notification as the tap handler gets it. */
export function tapped(data: unknown, action = "") {
  let closed = false;
  return event({
    action,
    notification: {
      data,
      close() {
        closed = true;
      },
    },
    closed: () => closed,
  });
}
