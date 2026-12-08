---
name: direct-push
description: Add push notifications to a project with the direct-push package (APNs, FCM and Web Push from the project's own backend). Use when the user wants push notifications, a device registry, an outbox with retries, or the iOS, Android or web client that registers a device.
---

# direct-push

Push notifications from the project's own backend, straight to Apple (APNs), Google (FCM HTTP v1) and the browsers
(Web Push). Zero dependencies. The full manual is the package's README: `node_modules/direct-push/README.md`, or
https://whitebear.io/en/oss/direct-push/docs. Read the section you need there before writing code.

## Start with the wizards

1. `npx direct-push init` where the server runs: it asks which platforms, checks the APNs `.p8` and the Firebase
   service account with Apple and Google, makes the VAPID keys, writes `.env`, and for Supabase or Cloudflare offers
   to upload the secrets. Let the user run it when it asks for files or confirmation; never print a key's value.
2. `npx direct-push app` in each app's folder: it finds the web, Android and iOS projects and adds the client.

## Pick the import by where the server runs

| Runtime | APNs | Import |
| --- | --- | --- |
| Deno, Supabase Edge Functions | yes | `npm:direct-push@1.0.5`, `npm:direct-push@1.0.5/server`, `npm:direct-push@1.0.5/postgres` |
| Node 22.18+, Bun (servers, Vercel, Netlify, Lambda) | yes, over `node:http2` | `direct-push/node` for `createPush`, plus `direct-push/server` |
| Cloudflare Workers | no | `direct-push/worker` (FCM and Web Push only) |
| Browser | | `direct-push/web` (subscribe), `direct-push/sw` (the service worker) |

Databases for the server: `direct-push/sqlite`, `direct-push/postgres` (Supabase, Neon, PGlite), `direct-push/d1`.

## Rules

- On Node and Bun, give the server a push made by `direct-push/node`'s `createPush`: their global fetch can't reach
  APNs. A Worker can't reach APNs at all; iOS devices need a server on Deno, Node or Bun.
- The server needs a clock: `server.tick()` every minute (a timer, pg_cron calling `/push/tick` with the cron secret,
  a Worker cron trigger). Without it the outbox never sends.
- `authorize` must return the signed-in user's id from the request (their session), or null. Never trust a user id
  sent in the body.
- Keys live in the environment or the platform's secrets (`APNS_*`, `FCM_SERVICE_ACCOUNT`, `VAPID_*`). Never commit a
  `.p8`, a service account or a private VAPID key, and never echo them in output.
- Just sending, with no server: `createPush(pushFromEnv(env)).send(devices, message)`; delete devices whose result
  says `dead`.
