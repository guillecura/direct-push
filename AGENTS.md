# direct-push: notes for agents working on this repository

Push notifications from your own backend: senders for APNs, FCM HTTP v1 and Web Push, a server with a device registry
and an outbox, and clients for iOS, Android and the web. The README is the manual and the docs at
https://whitebear.io/en/oss/direct-push/docs are built from it at each release tag: keep it true whenever code changes.

## Layout

- `src/senders/`: `apns.ts`, `fcm.ts`, `webpush.ts`, and the JWT and base64 they share. WebCrypto and fetch only.
- `src/runtime/`: APNs over `node:http2` for Node and Bun (their global fetch speaks HTTP/1.1, which APNs refuses).
- `src/server/`: `createPushServer`: the HTTP routes (`api.ts`), devices, the outbox (`flush.ts`), and the three SQL
  functions a database needs (`sql.ts`). `src/stores/`: SQLite, Postgres and D1.
- `src/web.ts`, `src/sw.ts`: the browser's subscription and service worker. `clients/swift`, `clients/android`: the apps'.
- `src/cli.ts`, `init.ts`, `apps.ts`, `tui.ts`: `npx direct-push init`, `app`, `vapid-keys`, `send`.
- `examples/`: Supabase, Node, Cloudflare. `skills/direct-push/SKILL.md`: the skill users copy into their projects.

## Rules

- Zero runtime dependencies. Everything runs on Deno, Node 22.18+, Bun and Workers unless the README's runtime table
  says otherwise; a change that needs a Node-only API goes behind `direct-push/node`.
- Nothing throws on a failed push: every device gets a result that says why, without the token or a key in it.
- Never log, print or commit a key, a token, a `.p8` or a service account; tests use generated ones.

## Check

```sh
npm test && npm run typecheck && npm run build
npm run test:deno
swift test
cd clients/android && ./gradlew testDebugUnitTest
```

Releases are a version bump and a `vX.Y.Z` tag, made by the maintainers only (README, Develop).
