// node server.ts  (Node 22.18+ runs TypeScript as it is; npm install direct-push jose)
//
// The server on a SQLite file, its routes on node:http and its clock on a timer. The services come from the
// environment (APNS_*, FCM_SERVICE_ACCOUNT, VAPID_*), and APNs goes over HTTP/2 through direct-push/node: the
// server given only options would build its push with the global fetch, which APNs refuses.
import { createServer } from "node:http";
import { jwtVerify } from "jose";
import { apnsFetch, createPush, pushFromEnv } from "direct-push/node";
import { createPushServer } from "direct-push/server";
import { openSqlite } from "direct-push/sqlite";

const session = new TextEncoder().encode(process.env.SESSION_SECRET);

const server = createPushServer({
  // Or Postgres: pgSql(new pg.Pool({ connectionString: process.env.DATABASE_URL })) from direct-push/postgres.
  sql: await openSqlite(process.env.PUSH_DATABASE ?? "./push.db"),
  push: createPush(pushFromEnv(process.env)),
  // The app's own sign-in: here a session JWT (HS256, SESSION_SECRET) whose subject is the user's id. One that
  // doesn't verify throws, which the server answers 401.
  authorize: async (req) => {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    return token ? ((await jwtVerify(token, session)).payload.sub ?? null) : null;
  },
  adminToken: process.env.ADMIN_TOKEN,
  observe: (event) => {
    if (event.kind === "config" || event.kind === "failed") console.error("push", event);
  },
});

// node:http in, Request → Response out: the server speaks the web's own types, as it does on every platform.
const http = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, String(value));
  const answer = await server.fetch(
    new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
    }),
  );
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
});
http.listen(Number(process.env.PORT ?? 8787));

// Every minute: what is due, and when, is the outbox's to say.
const clock = setInterval(() => server.tick().catch((e) => console.error("push tick", e)), 60_000);

process.on("SIGTERM", () => {
  clearInterval(clock);
  http.close();
  void apnsFetch.close();
});
