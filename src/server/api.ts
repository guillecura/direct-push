/**
 * The HTTP API: `Request` in, `Response` out, the same on Workers, Node, Deno and
 * Bun. Everything answers JSON, errors as `{ error }`.
 *
 * Devices (`/devices`, behind `authorize`): an app registers the device it runs on,
 * forgets it at sign-out, lists the user's, and asks for a test push to itself.
 * Each acts on the caller's own devices only; whose they are is what `authorize`
 * answers, from the request (a session JWT, a cookie).
 *
 * Clock (`/tick`): for a platform whose scheduler calls a URL (Vercel Cron,
 * Supabase's pg_cron with pg_net, a GitHub Action, crontab and curl), behind the
 * cron secret or the admin token.
 *
 * Messages (`/messages`, behind the admin token): another backend queues pushes.
 */

import type { Message, Result } from "../message.ts";
import { DeviceError, readLocale, type DeviceMeta, type StoredDevice, type UnregisterOptions } from "./devices.ts";
import { OutboxError, type OutboxItem, type TickSummary } from "./flush.ts";

export interface ApiOptions {
  /** Where the API answers: `/push` unless told otherwise. */
  base: string;
  /** Whose request this is; null for nobody. Without it the device routes are off. */
  authorize?: (req: Request) => string | null | undefined | Promise<string | null | undefined>;
  mayTick(req: Request): boolean;
  isAdmin(req: Request): boolean;
  /** Checks the device (throwing `DeviceError` for one that can't be) and keeps it. */
  register(userId: string, device: unknown, meta: DeviceMeta): Promise<StoredDevice>;
  unregister(token: string, userId: string, o: UnregisterOptions): Promise<boolean>;
  devices(userId: string): Promise<StoredDevice[]>;
  /** One push to the caller's device with that token; null when there is no such device of theirs. */
  test(userId: string, token: string, message: Message): Promise<Result | "off" | null>;
  tick(): Promise<TickSummary>;
  enqueue(items: OutboxItem[]): Promise<number>;
}

/**
 * Open to every origin, as an API behind a bearer token can be: a page elsewhere can't get the user's token, and a
 * request with cookies is refused by the browser under `*`.
 */
const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

export const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...CORS },
  });

const fail = (error: string, status = 400) => json({ error }, status);

/** What a device looks like to its owner: everything but the browser's keys. */
export function deviceView(d: StoredDevice) {
  return {
    id: d.id,
    platform: d.platform,
    token: d.token,
    env: d.env,
    locale: d.locale,
    enabled: d.enabled,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

/** A result without its device (the caller sent it). */
export function resultView(r: Result) {
  const { device: _device, ...rest } = r;
  return rest;
}

/**
 * A test push's result, as its caller sees it. A browser's endpoint is whatever the client registered, so for one
 * the reason says the kind of failure only (`timeout`, `network`, `HTTP 500`), never what came back or why the
 * connection failed: those would tell the caller about machines the server can reach and they can't.
 */
export function testView(r: Result) {
  const view = resultView(r);
  // What the server said itself (a size, keys that can't be used, a redirect refused) holds nothing of the other end's.
  const ours = r.skipped || (r.status === 413 && r.reason === "PayloadTooLarge") || /^(InvalidSubscription|Redirect)\b/.test(r.reason ?? "");
  if (r.device.platform !== "web" || r.ok || ours) return view;
  const reason = r.status > 0 ? `HTTP ${r.status}` : r.reason?.startsWith("timeout") ? "timeout" : r.config ? "config" : "network";
  const { id: _id, ...rest } = view;
  return { ...rest, reason };
}

class BodyError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * The body as JSON. Only `application/json` is read: a form or plain text is what another site can make a browser
 * send without asking first, and with a cookie for `authorize` that would let it register its own device to the
 * user's account. JSON needs the browser to ask (a CORS preflight), which nobody else's page gets an answer to that
 * carries a cookie.
 */
async function body(req: Request, limit: number): Promise<unknown> {
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") throw new BodyError("the body is JSON (Content-Type: application/json)", 415);
  const text = await req.text();
  if (text.length > limit) throw new BodyError("the body is too large", 413);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BodyError("the body is not JSON", 400);
  }
}

const field = (o: unknown, k: string): unknown => (typeof o === "object" && o !== null ? (o as Record<string, unknown>)[k] : undefined);
const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

/** What a test push says unless the request gives its own words. */
export const TEST_MESSAGE: Message = { title: "Test notification", body: "Notifications work on this device.", data: { type: "test" } };

/** Answers a request: one of the routes under `base`, or a 404. */
export async function handleApi(req: Request, o: ApiOptions): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/\/+$/, "");
  if (path !== o.base && !path.startsWith(`${o.base}/`)) return fail("not found", 404);
  const route = path.slice(o.base.length);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  try {
    switch (route) {
      case "/devices":
      case "/devices/test": {
        if (!o.authorize) return fail("not found", 404);
        const allowed = route === "/devices" ? ["GET", "POST", "DELETE"] : ["POST"];
        if (!allowed.includes(req.method)) return fail("method not allowed", 405);
        // A check that throws (a JWT library on a bad token, most often) is a no.
        const userId = await Promise.resolve()
          .then(() => o.authorize!(req))
          .catch(() => null);
        if (typeof userId !== "string" || userId === "") return fail("unauthorized", 401);

        if (req.method === "GET") return json({ devices: (await o.devices(userId)).map(deviceView) });
        const input = await body(req, 16 * 1024);
        if (route === "/devices/test") {
          const token = text(field(input, "token") ?? field(input, "endpoint"), 4096);
          if (!token) return fail("token is the device's token (or a browser's endpoint)");
          const words = { title: text(field(input, "title"), 200), body: text(field(input, "body"), 500) };
          const message: Message = words.title || words.body ? { ...TEST_MESSAGE, ...words } : TEST_MESSAGE;
          const result = await o.test(userId, token, message);
          if (result === null) return fail("no such device", 404);
          if (result === "off") return fail("this device is switched off", 409);
          return json({ ok: result.ok, result: testView(result) });
        }
        if (req.method === "DELETE") {
          const token = text(field(input, "token") ?? field(input, "endpoint"), 4096);
          if (!token) return fail("token is the device's token (or a browser's endpoint)");
          // `onlyEnabled`: notifications turned off on the phone, not a sign-out; a device switched off in the app stays.
          return json({ ok: true, removed: await o.unregister(token, userId, { onlyEnabled: field(input, "onlyEnabled") === true }) });
        }
        const enabled = field(input, "enabled");
        const meta: DeviceMeta = {
          locale: readLocale(field(input, "locale")),
          ...(typeof enabled === "boolean" ? { enabled } : {}),
        };
        return json({ ok: true, device: deviceView(await o.register(userId, input, meta)) });
      }

      case "/tick":
        if (req.method !== "POST" && req.method !== "GET") return fail("method not allowed", 405);
        if (!o.mayTick(req)) return fail("unauthorized", 401);
        return json({ ok: true, ...(await o.tick()) });

      case "/messages": {
        if (req.method !== "POST") return fail("method not allowed", 405);
        if (!o.isAdmin(req)) return fail("unauthorized", 401);
        const input = await body(req, 1024 * 1024);
        const list = Array.isArray(input) ? input : Array.isArray(field(input, "messages")) ? (field(input, "messages") as unknown[]) : [input];
        return json({ ok: true, queued: await o.enqueue(list as OutboxItem[]) });
      }
    }
    return fail("not found", 404);
  } catch (e) {
    if (e instanceof BodyError) return fail(e.message, e.status);
    if (e instanceof DeviceError || e instanceof OutboxError) return fail(e.message, 400);
    throw e;
  }
}
