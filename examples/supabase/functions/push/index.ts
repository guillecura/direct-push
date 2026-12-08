// The server as a Supabase Edge Function: `supabase functions deploy push --no-verify-jwt` (the device routes check
// the user's session themselves, and pg_cron calls /push/tick with the cron secret, which is no JWT).
//
// The devices and the outbox go in your project's own Postgres (push_devices, push_outbox), beside your tables, so
// your SQL can queue pushes too (see ../../README.md). Deno's fetch speaks HTTP/2, so APNs works as it is.
import postgres from "npm:postgres@3";
import { pushFromEnv } from "npm:direct-push@1.0.6";
import { createPushServer } from "npm:direct-push@1.0.6/server";
import { postgresJsSql } from "npm:direct-push@1.0.6/postgres";

// The pooler takes no prepared statements.
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false });

const server = createPushServer({
  sql: postgresJsSql(sql),
  // APNS_*, FCM_SERVICE_ACCOUNT, VAPID_*: whichever are set (supabase secrets set …).
  push: pushFromEnv((name) => Deno.env.get(name)),
  authorize: signedIn,
  cronSecret: Deno.env.get("PUSH_CRON_SECRET"),
  adminToken: Deno.env.get("PUSH_ADMIN_TOKEN"),
  // A key, the topic or the project is wrong: the rows are given up on, and this says why.
  observe: (event) => {
    if (event.kind === "config" || event.kind === "failed") console.error("push", JSON.stringify(event));
  },
});

Deno.serve((req) => server.fetch(req));

/** The signed-in user's id: Supabase Auth is asked about the request's own session token. */
async function signedIn(req: Request): Promise<string | null> {
  const authorization = req.headers.get("authorization");
  if (!authorization) return null;
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, {
    headers: { authorization, apikey: Deno.env.get("SUPABASE_ANON_KEY")! },
  });
  if (!res.ok) {
    await res.body?.cancel();
    return null;
  }
  return ((await res.json()) as { id?: string }).id ?? null;
}
