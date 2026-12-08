// The library alone, with no server: one message to the devices given, and each device's answer back.
// `supabase functions deploy send --no-verify-jwt`; the caller (your backend, a database webhook) sends
// `Authorization: Bearer <SEND_SECRET>` and `{ "devices": [...], "message": {...} }`.
//
// The answers are yours to keep: delete a device that is `dead`, store an APNs token's `env` when one comes back.
// The server (../push) does that itself.
import { createPush, pushFromEnv, type Device, type Message } from "npm:direct-push@1.0.5";

const push = createPush(pushFromEnv((name) => Deno.env.get(name)));
const secret = Deno.env.get("SEND_SECRET") ?? "";

Deno.serve(async (req) => {
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (req.method !== "POST" || !secret || !same(given, secret)) return Response.json({ error: "unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { devices?: Device[]; message?: Message } | null;
  if (!Array.isArray(body?.devices) || !body.message || typeof body.message !== "object") {
    return Response.json({ error: "the body is { devices, message }" }, { status: 400 });
  }
  // Never throws: each device's result says what happened to it.
  return Response.json({ results: await push.send(body.devices, body.message) });
});

/** Two secrets compared in a time that doesn't say where they differ. */
function same(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
