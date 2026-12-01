// A Cloudflare Worker with D1: FCM (Android) and Web Push (browsers). The services come from the Worker's secrets
// under the names pushFromEnv reads; ADMIN_TOKEN and CRON_SECRET too. APNs is out of a Worker's reach: its fetch
// speaks HTTP/1.1 to APNs, which takes HTTP/2 only, so iOS devices belong to a server on Deno, Node or Bun.
import { jwtVerify } from "jose";
import { pushWorker, type PushWorkerEnv } from "direct-push/worker";

interface Env extends PushWorkerEnv {
  SESSION_SECRET: string;
}

export default pushWorker<Env>((env) => ({
  // The app's own sign-in: here a session JWT (HS256, SESSION_SECRET) whose subject is the user's id. One that
  // doesn't verify throws, which the server answers 401.
  authorize: async (req) => {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!token) return null;
    const { payload } = await jwtVerify(token, new TextEncoder().encode(env.SESSION_SECRET));
    return payload.sub ?? null;
  },
  // Kept a while after the answer through ctx.waitUntil: an alert when a key or the project is wrong.
  observe: (event) => {
    if (event.kind === "config" || event.kind === "failed") console.error("push", JSON.stringify(event));
  },
}));
