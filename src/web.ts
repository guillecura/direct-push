/**
 * The browser's half of Web Push: ask for permission, subscribe with the app's VAPID key, and hand the subscription to
 * a server as a `Device`.
 *
 * ```ts
 * import { register, subscribe } from "direct-push/web";
 *
 * button.onclick = async () => {
 *   const device = await subscribe({ vapidPublicKey, serviceWorker: "/sw.js" });
 *   await register("/push/devices", device, { headers: { authorization: `Bearer ${token}` } });
 * };
 * ```
 *
 * Where it differs from browser to browser:
 *
 * - Safari prompts only for a request made while a tap is being handled, and a tap stops counting at the first
 *   `await`; so `subscribe` asks before it awaits anything, and must be called from the tap itself.
 * - On an iPhone or iPad, Safari has Web Push only for a site added to the Home Screen and opened from there (iOS
 *   16.4 and later). In a tab there is no `PushManager` at all: `permission()` says `"home-screen"`, so the page can
 *   say so instead of offering a switch that can't work.
 * - A subscription made with another VAPID key can't be sent to, and the browser refuses a second one beside it: a
 *   new key (a rotation, a staging build) means unsubscribing first, which `subscribe` does.
 * - The browser may replace a subscription on its own, and drops it when notifications are blocked or reset. Call
 *   `current()` on every load and register what it returns (registering again is harmless); `stale()` says which
 *   endpoint to drop.
 *
 * Nothing here runs on import, and every call is safe where there is no browser (server rendering): `permission()`
 * says `"unsupported"`, `current()` gives null.
 */

import { fromBase64, type Bytes } from "./senders/base64.ts";
import type { Device } from "./message.ts";
import { deviceOf, type WebDevice } from "./sw.ts";

export { deviceOf, type WebDevice };

/** The browser's notification permission, or why there is none to ask for. */
export type Permission =
  | "granted"
  | "denied"
  | "default"
  /** No Web Push in this browser (or not on a secure origin). */
  | "unsupported"
  /** An iPhone or iPad in a Safari tab: it works once the site is added to the Home Screen and opened from there. */
  | "home-screen";

/** Why `subscribe` gave no device. */
export type SubscribeFailure = "unsupported" | "home-screen" | "denied" | "dismissed" | "no-service-worker";

export class SubscribeError extends Error {
  override name = "SubscribeError";
  /**
   * `unsupported` and `home-screen` as `permission()` says them; `denied`, notifications are blocked for the site
   * (only the browser's settings can undo it, a page can't ask again); `dismissed`, the prompt was closed without an
   * answer; `no-service-worker`, there is none to subscribe through, or it failed to install.
   */
  readonly reason: SubscribeFailure;
  constructor(reason: SubscribeFailure, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** A service worker to subscribe through: its script, to register (or find already registered), and how. */
export type ServiceWorkerScript = string | URL | ({ url: string | URL } & RegistrationOptions);

export interface SubscribeOptions {
  /** The VAPID public key, base64url (the `publicKey` of `npx direct-push vapid-keys`, or `VAPID_PUBLIC_KEY`). */
  vapidPublicKey: string;
  /** The worker's registration, when the page has it at hand. */
  registration?: ServiceWorkerRegistration;
  /** Or the worker's script, registered here when it isn't yet. Neither: the one already registered for this page. */
  serviceWorker?: ServiceWorkerScript;
}

/** Where the browser stands, without asking anything. */
export function permission(): Permission {
  const support = supported();
  return support === true ? Notification.permission : support;
}

/**
 * Subscribes this browser and gives it as a `Device` for the server. Asks for permission first when it hasn't been
 * given, so call it from a tap or a click (see Safari above). Subscribing again with the same key gives the same
 * subscription; with another key, a new one.
 *
 * Throws a `SubscribeError` when there is no device to give (its `reason` says why), and a `TypeError` for a key that
 * isn't a VAPID public key.
 */
export async function subscribe(options: SubscribeOptions): Promise<WebDevice> {
  const support = supported();
  if (support !== true) throw new SubscribeError(support, unsupportedMessage(support));
  const key = vapidKey(options.vapidPublicKey);
  // Asked before anything is awaited: Safari forgets the tap at the first await, and then never shows the prompt.
  // Blocked is not asked at all: only the browser's settings can undo it.
  const was = Notification.permission;
  const answer = was === "granted" || was === "denied" ? was : await Notification.requestPermission();
  if (answer === "denied") throw new SubscribeError("denied", "notifications are blocked for this site");
  if (answer !== "granted") throw new SubscribeError("dismissed", "the permission prompt was closed without an answer");

  const registration = await workerFor(options);
  const manager = registration.pushManager;
  let existing = await manager.getSubscription();
  if (existing && (sameKey(existing, key) === false || expired(existing))) {
    await existing.unsubscribe();
    existing = null;
  }
  if (existing && sameKey(existing, key)) return remembered(deviceOf(existing));

  let subscription: PushSubscription;
  try {
    // With one already there whose key the browser doesn't say, this gives it back when the key is the same.
    subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  } catch (error) {
    // And refuses when it isn't (InvalidStateError): that one goes, and this tries once more.
    if (!existing || !(error instanceof Error && error.name === "InvalidStateError")) throw error;
    await existing.unsubscribe();
    subscription = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }
  return remembered(deviceOf(subscription));
}

/**
 * This browser's subscription as a `Device`, when it can receive: permission granted, a subscription, and (given the
 * key) made with that key. Null otherwise. Asks nothing, so it is fine on every load.
 */
export async function current(
  options: { vapidPublicKey?: string; registration?: ServiceWorkerRegistration } = {},
): Promise<WebDevice | null> {
  if (supported() !== true || Notification.permission !== "granted") return null;
  const subscription = await subscriptionOf(options.registration);
  if (!subscription || expired(subscription)) return null;
  if (options.vapidPublicKey && sameKey(subscription, vapidKey(options.vapidPublicKey)) === false) return null;
  return remembered(deviceOf(subscription));
}

/**
 * Unsubscribes this browser (signing out, a switch turned off), and gives the device it was, to drop from the server
 * (`unregister`). Null when it had none.
 */
export async function unsubscribe(options: { registration?: ServiceWorkerRegistration } = {}): Promise<WebDevice | null> {
  remember(null);
  const subscription = await subscriptionOf(options.registration);
  if (!subscription) return null;
  let device: WebDevice | null = null;
  try {
    device = deviceOf(subscription);
  } catch {}
  await subscription.unsubscribe();
  return device;
}

/**
 * The endpoint this browser was registered with and can no longer receive at, to drop from the server: notifications
 * blocked or reset in the browser's settings (which drops the subscription with no word to the page), or a
 * subscription the browser replaced. Until then the server takes it for a browser that receives. Forgotten once
 * given; null when there is none.
 */
export async function stale(options: { registration?: ServiceWorkerRegistration } = {}): Promise<string | null> {
  const last = recall();
  if (!last) return null;
  const now = await current(options).catch(() => null);
  if (now?.endpoint === last) return null;
  if (!now) remember(null);
  return last;
}

// MARK: The server

export interface RegisterOptions {
  /** Whatever the server needs to know who this is, e.g. `{ authorization: \`Bearer ${token}\` }`. */
  headers?: HeadersInit;
  /** POST unless given. */
  method?: string;
  /** The language the server writes this device's pushes in. */
  locale?: string;
  /**
   * The device's switch in the app ("Receive notifications on this device"): false keeps it registered but sent
   * nothing. Left out, the server keeps what it had (on, for a new device).
   */
  enabled?: boolean;
  /** For a server on another origin that reads a cookie: `"include"`. */
  credentials?: RequestCredentials;
  fetch?: typeof fetch;
}

/** The server said no: its status and what it said. */
export class RegisterError extends Error {
  override name = "RegisterError";
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string, message: string) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

/**
 * Sends the device to a server, as JSON (the device, and `locale` and `enabled` when given): what `direct-push/server` takes at
 * `POST {basePath}/devices`. Registering the same device again only refreshes it. Gives the response; throws a
 * `RegisterError` for any status but 2xx.
 */
export function register(url: string | URL, device: Device, options: RegisterOptions = {}): Promise<Response> {
  const body: Record<string, unknown> = { ...device };
  if (options.locale) body.locale = options.locale;
  if (typeof options.enabled === "boolean") body.enabled = options.enabled;
  return call(url, options.method ?? "POST", body, options);
}

/** The device's switch in the app, on or off: `register` with `enabled`. */
export function setEnabled(
  url: string | URL,
  device: Device,
  enabled: boolean,
  options: Omit<RegisterOptions, "method" | "enabled"> = {},
): Promise<Response> {
  return register(url, device, { ...options, enabled });
}

/** A device of the account, as `GET {basePath}/devices` lists them (a browser's keys left out). */
export interface ServerDevice {
  id: string;
  platform: Device["platform"];
  /** The APNs or FCM token, or the browser's endpoint. */
  token: string;
  env: "production" | "sandbox" | null;
  locale: string | null;
  enabled: boolean;
  /** Milliseconds since 1970. */
  createdAt: number;
  /** When it last registered, in milliseconds since 1970. */
  updatedAt: number;
}

/**
 * The account's devices, from `GET {basePath}/devices`: to show its phones and browsers, or to tell whether another
 * of them receives. This browser is the one whose `token` is its endpoint (`current()`'s).
 */
export async function devices(url: string | URL, options: Omit<RegisterOptions, "method" | "locale" | "enabled"> = {}): Promise<ServerDevice[]> {
  const res = await call(url, "GET", undefined, options);
  const list = ((await res.json()) as { devices?: unknown }).devices;
  return Array.isArray(list) ? (list as ServerDevice[]) : [];
}

/**
 * Tells a server to drop a device (or an endpoint, as `stale()` and `unsubscribe()` give them): `{ token }` in a
 * DELETE, what `direct-push/server` takes at `DELETE {basePath}/devices`.
 */
export function unregister(
  url: string | URL,
  device: Device | string,
  options: Omit<RegisterOptions, "method" | "locale" | "enabled"> & {
    /**
     * Only if the device is switched on: notifications turned off in the browser, not a sign-out. A device the person
     * switched off in the app stays, so turning notifications back on finds it as they left it.
     */
    onlyEnabled?: boolean;
  } = {},
): Promise<Response> {
  const token = typeof device === "string" ? device : device.platform === "web" ? device.endpoint : device.token;
  return call(url, "DELETE", options.onlyEnabled ? { token, onlyEnabled: true } : { token }, options);
}

async function call(url: string | URL, method: string, body: unknown, options: RegisterOptions): Promise<Response> {
  const headers = new Headers(options.headers);
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    init.body = JSON.stringify(body);
  }
  if (options.credentials) init.credentials = options.credentials;
  const res = await (options.fetch ?? fetch)(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new RegisterError(res.status, text, `${method} ${String(url)}: ${res.status}${text ? ` ${text.slice(0, 200)}` : ""}`);
  }
  return res;
}

// MARK: The browser

/** Push here, or why not. Every name is looked up when called: nothing touches a browser on import. */
function supported(): true | "unsupported" | "home-screen" {
  if (typeof navigator === "undefined") return "unsupported";
  if ("serviceWorker" in navigator && "PushManager" in globalThis && "Notification" in globalThis) return true;
  return appleMobile() && !standalone() ? "home-screen" : "unsupported";
}

function unsupportedMessage(support: "unsupported" | "home-screen"): string {
  return support === "home-screen"
    ? "on an iPhone or iPad, notifications need the site added to the Home Screen and opened from there"
    : "this browser has no Web Push (or the page isn't on a secure origin)";
}

function appleMobile(): boolean {
  const ua = navigator.userAgent ?? "";
  // iPadOS asks for desktop sites as a Mac does; the touch screen is what tells them apart.
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (navigator.maxTouchPoints ?? 0) > 1);
}

function standalone(): boolean {
  if ((navigator as { standalone?: boolean }).standalone === true) return true;
  return typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches;
}

function vapidKey(text: string): Bytes {
  let key: Bytes;
  try {
    key = fromBase64(String(text ?? ""));
  } catch {
    key = new Uint8Array(0);
  }
  if (key.length !== 65 || key[0] !== 4) {
    throw new TypeError(
      "vapidPublicKey: not a VAPID public key (base64url of an uncompressed P-256 point, 65 bytes, as `npx direct-push vapid-keys` prints it)",
    );
  }
  return key;
}

/** Whether the subscription was made with this key; undefined when the browser doesn't say. */
function sameKey(subscription: PushSubscription, key: Uint8Array): boolean | undefined {
  const theirs = subscription.options?.applicationServerKey;
  if (!theirs) return undefined;
  const bytes = new Uint8Array(theirs);
  return bytes.length === key.length && bytes.every((b, i) => b === key[i]);
}

function expired(subscription: PushSubscription): boolean {
  const at = subscription.expirationTime;
  return typeof at === "number" && at <= Date.now();
}

async function subscriptionOf(registration: ServiceWorkerRegistration | undefined): Promise<PushSubscription | null> {
  if (!registration) {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
    registration = await navigator.serviceWorker.getRegistration();
  }
  // Optional: a Safari tab has service workers but no PushManager.
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

/** The registration to subscribe through, once its worker is active: Chrome refuses to subscribe before. */
async function workerFor(options: SubscribeOptions): Promise<ServiceWorkerRegistration> {
  if (options.registration) return activated(options.registration);
  const container = navigator.serviceWorker;
  if (options.serviceWorker !== undefined) {
    const given = options.serviceWorker;
    const { url, ...how } = typeof given === "string" || given instanceof URL ? { url: given } : given;
    return activated(await container.register(url, how));
  }
  const found = await container.getRegistration();
  if (!found) {
    throw new SubscribeError("no-service-worker", "no service worker is registered for this page: pass `serviceWorker` (its script) or `registration`");
  }
  return activated(found);
}

async function activated(registration: ServiceWorkerRegistration): Promise<ServiceWorkerRegistration> {
  if (registration.active) return registration;
  const worker = registration.installing ?? registration.waiting;
  if (!worker) throw new SubscribeError("no-service-worker", "the service worker has no worker installing or active");
  await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (registration.active || worker.state === "activated") {
        worker.removeEventListener("statechange", check);
        resolve();
      } else if (worker.state === "redundant") {
        worker.removeEventListener("statechange", check);
        reject(new SubscribeError("no-service-worker", "the service worker failed to install"));
      }
    };
    worker.addEventListener("statechange", check);
    check();
  });
  return registration;
}

// MARK: The endpoint this browser registered

const ENDPOINT_KEY = "direct-push:endpoint";

/** Kept so `stale()` can name it once the browser has dropped it. Storage can be missing or refuse (private modes). */
function remember(endpoint: string | null): void {
  try {
    if (endpoint) localStorage.setItem(ENDPOINT_KEY, endpoint);
    else localStorage.removeItem(ENDPOINT_KEY);
  } catch {}
}

function remembered(device: WebDevice): WebDevice {
  remember(device.endpoint);
  return device;
}

function recall(): string | null {
  try {
    return localStorage.getItem(ENDPOINT_KEY);
  } catch {
    return null;
  }
}
