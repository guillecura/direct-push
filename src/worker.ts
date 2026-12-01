/**
 * The server as a Cloudflare Worker, with D1:
 *
 *   // src/index.ts
 *   import { pushWorker } from "direct-push/worker";
 *   export default pushWorker((env) => ({ authorize: (req) => userFrom(req, env) }));
 *
 *   # wrangler.toml
 *   [[d1_databases]]   binding = "DB", database_name = "push", database_id = "…"
 *   [triggers]         crons = ["* * * * *"]
 *   # npx wrangler secret put FCM_SERVICE_ACCOUNT   (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT,
 *   #                                                the APNS_* ones, ADMIN_TOKEN, CRON_SECRET)
 *
 * The services come from the Worker's secrets, under the names `pushFromEnv` reads, unless the options give `push`.
 * The Cron Trigger only wakes it: what goes out and when is the outbox's, so every minute is right whatever the
 * pushes are. FCM and Web Push need fetch and WebCrypto, which a Worker has; APNs takes HTTP/2 only, so whether a
 * Worker reaches it is the README's platform table's to say.
 */

import { pushFromEnv } from "./env.ts";
import type { Push, PushOptions } from "./push.ts";
import { createPushServer, type PushServer, type PushServerOptions } from "./server/index.ts";
import { d1Sql, type D1Like } from "./stores/d1.ts";

export interface PushWorkerEnv {
  DB: D1Like;
  ADMIN_TOKEN?: string;
  CRON_SECRET?: string;
}

/** The server's options but the database (the `DB` binding); `push` is read from the secrets unless given. */
export type PushWorkerOptions = Omit<PushServerOptions, "sql" | "push"> & { push?: PushOptions | Push };

type Ctx = { waitUntil(p: Promise<unknown>): void };

export function pushWorker<E extends PushWorkerEnv>(options: PushWorkerOptions | ((env: E) => PushWorkerOptions) = {}) {
  let made: { env: E; server: PushServer } | null = null;
  const server = (env: E) => {
    if (made?.env !== env) {
      const o = typeof options === "function" ? options(env) : options;
      const vars = env as unknown as Record<string, unknown>;
      made = {
        env,
        server: createPushServer({
          ...o,
          sql: d1Sql(env.DB),
          push: o.push ?? pushFromEnv((name) => (typeof vars[name] === "string" ? (vars[name] as string) : undefined)),
          adminToken: o.adminToken ?? env.ADMIN_TOKEN,
          cronSecret: o.cronSecret ?? env.CRON_SECRET,
        }),
      };
    }
    return made.server;
  };
  return {
    fetch(req: Request, env: E, ctx?: Ctx): Promise<Response> {
      return server(env).fetch(req, ctx ? (p) => ctx.waitUntil(p) : undefined);
    },
    /** A tick now, not at `scheduledTime`: a row queued since the trigger fired is due too. */
    scheduled(_event: { scheduledTime: number }, env: E, ctx: Ctx): void {
      ctx.waitUntil(server(env).tick());
    },
  };
}
