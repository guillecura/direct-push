#!/usr/bin/env node
/**
 *   direct-push vapid-keys [--json]                       a new VAPID key pair, for Web Push
 *   direct-push send --apns TOKEN | --fcm TOKEN | --web SUBSCRIPTION [message flags]
 *                                                         one push to one device, to see the keys work
 *
 * `send` reads the credentials from the environment under the names `pushFromEnv` knows (APNS_*, FCM_SERVICE_ACCOUNT,
 * VAPID_*), or from a file with `--env-file`, and goes through `direct-push/node`: APNs over HTTP/2, the environment
 * learned when the token's isn't given. It prints the result as JSON, and exits 1 unless the service took the push.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { PUSH_SERVICES, apnsFetch, createPush, generateVapidKeys, pushFromEnv, type Device, type Message, type Result } from "./node.ts";

const HELP = `direct-push vapid-keys [--json]
  A new VAPID key pair for Web Push, as VAPID_PUBLIC_KEY= and VAPID_PRIVATE_KEY= lines (or JSON).

direct-push send (--apns TOKEN [--apns-env sandbox|production] | --fcm TOKEN | --web SUBSCRIPTION)
                 [--title TEXT] [--body TEXT] [--data JSON] [--url URL] [--image URL] [--badge N]
                 [--collapse-id ID] [--silent] [--env-file PATH]
  One push to one device. SUBSCRIPTION is the browser's PushSubscription as JSON ({ endpoint, keys }).
  The credentials come from the environment (or --env-file):
    APNS_KEY_ID APNS_TEAM_ID APNS_PRIVATE_KEY APNS_BUNDLE_ID [APNS_ENV]
    FCM_SERVICE_ACCOUNT
    VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY VAPID_SUBJECT
  Prints the result as JSON; exits 1 unless the service took the push.`;

/** What each platform needs from the environment, for a `not-configured` that says what to set. */
const NEEDS: Record<Device["platform"], string> = {
  apns: "APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY and APNS_BUNDLE_ID",
  fcm: "FCM_SERVICE_ACCOUNT (the service account's JSON key)",
  web: "VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT",
};

class Usage extends Error {}

const { positionals, values } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        help: { type: "boolean", short: "h" },
        json: { type: "boolean" },
        apns: { type: "string" },
        "apns-env": { type: "string" },
        fcm: { type: "string" },
        web: { type: "string" },
        title: { type: "string" },
        body: { type: "string" },
        data: { type: "string" },
        url: { type: "string" },
        image: { type: "string" },
        badge: { type: "string" },
        "collapse-id": { type: "string" },
        silent: { type: "boolean" },
        "env-file": { type: "string" },
      },
    });
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    process.exit(1);
  }
})();
const command = positionals[0];

if (values.help || (command !== "vapid-keys" && command !== "send")) {
  if (command && !values.help) console.error(`Unknown command: ${command}\n`);
  console.log(HELP);
  process.exit(values.help ? 0 : 1);
}

if (command === "vapid-keys") {
  const keys = await generateVapidKeys();
  if (values.json) {
    console.log(JSON.stringify(keys, null, 2));
  } else {
    console.log(`VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}`);
    // On stderr, so `direct-push vapid-keys >> .env` appends the keys and nothing else.
    console.error(
      "The public key also goes to the browser (subscribe's vapidPublicKey); the private one stays on the server.\n" +
        "Set VAPID_SUBJECT to a mailto: or https: URL too. Keep this pair: a new one voids every subscription made with it.",
    );
  }
} else {
  try {
    process.exitCode = await send();
  } catch (error) {
    console.error(error instanceof Usage ? `${error.message}\n\n${HELP}` : error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await apnsFetch.close();
  }
}

async function send(): Promise<number> {
  const device = deviceFromFlags();
  const message = messageFromFlags();
  if (values["env-file"]) loadEnvFile(values["env-file"]);

  // Wrong credentials throw here, with what is wrong with them (never their contents).
  const options = pushFromEnv(process.env);
  // The endpoint is the one typed here, by whoever holds the keys: theirs to try, a push service of their own too.
  if (device.platform === "web" && options.web) options.web = { ...options.web, pushServices: [...PUSH_SERVICES, hostOf(device.endpoint)] };
  const push = createPush(options);
  const [result] = await push.send(device, message);
  if (!result) throw new Error("no result");
  if (result.skipped && result.reason === "not-configured") {
    console.error(`${device.platform === "apns" ? "APNs" : device.platform === "fcm" ? "FCM" : "Web Push"} is not configured: set ${NEEDS[device.platform]}.`);
    return 1;
  }
  console.log(JSON.stringify(result, null, 2));
  console.error(summary(result));
  return result.ok ? 0 : 1;
}

/**
 * Node's own `process.loadEnvFile`; where there is none (Bun), the same idea: KEY=value lines, `#` comments, values
 * in quotes over several lines (a .p8 pasted whole), `\n` in double quotes. What the environment already has wins.
 */
function loadEnvFile(path: string) {
  if (typeof process.loadEnvFile === "function") return process.loadEnvFile(path);
  const text = readFileSync(path, "utf8");
  for (const m of text.matchAll(/^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*("(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`|[^\n#]*)/gm)) {
    let value = m[2]!.trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'" || quote === "`") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
      if (quote === '"') value = value.replace(/\\n/g, "\n");
    }
    process.env[m[1]!] ??= value;
  }
}

function deviceFromFlags(): Device {
  const given = (["apns", "fcm", "web"] as const).filter((p) => values[p] !== undefined);
  if (given.length !== 1) throw new Usage("send takes one device: --apns TOKEN, --fcm TOKEN or --web SUBSCRIPTION.");
  if (values.apns !== undefined) {
    const env = values["apns-env"]?.toLowerCase();
    if (env !== undefined && env !== "sandbox" && env !== "production" && env !== "development") {
      throw new Usage(`--apns-env is sandbox or production, not ${values["apns-env"]}.`);
    }
    // Not given, the sender learns it: the default environment first, then the other on BadDeviceToken.
    return { platform: "apns", token: values.apns.trim(), env: env === undefined ? null : env === "production" ? "production" : "sandbox" };
  }
  if (values.fcm !== undefined) return { platform: "fcm", token: values.fcm.trim() };
  return webDevice(values.web!);
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname;
  } catch {
    return "";
  }
}

/** The browser's `subscription.toJSON()` (`{ endpoint, keys: { p256dh, auth } }`), or a web Device as stored. */
function webDevice(text: string): Device {
  let s: { endpoint?: unknown; p256dh?: unknown; auth?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  try {
    s = JSON.parse(text) as typeof s;
  } catch {
    throw new Usage("--web is the PushSubscription as JSON: { \"endpoint\": …, \"keys\": { \"p256dh\": …, \"auth\": … } }.");
  }
  const endpoint = s?.endpoint;
  const p256dh = s?.keys?.p256dh ?? s?.p256dh;
  const auth = s?.keys?.auth ?? s?.auth;
  if (typeof endpoint !== "string" || typeof p256dh !== "string" || typeof auth !== "string") {
    throw new Usage("--web needs endpoint, keys.p256dh and keys.auth.");
  }
  return { platform: "web", endpoint, p256dh, auth };
}

function messageFromFlags(): Message {
  const message: Message = {};
  if (values.silent) {
    message.silent = true;
  } else {
    message.title = values.title ?? (values.body === undefined ? "direct-push" : undefined);
    message.body = values.body ?? (values.title === undefined ? "A test push: the keys work." : undefined);
  }
  if (values.data !== undefined) {
    let data: unknown;
    try {
      data = JSON.parse(values.data);
    } catch {
      data = undefined;
    }
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new Usage("--data is a JSON object.");
    message.data = data as Record<string, unknown>;
  }
  if (values.url !== undefined) message.url = values.url;
  if (values.image !== undefined) message.image = values.image;
  if (values["collapse-id"] !== undefined) message.collapseId = values["collapse-id"];
  if (values.badge !== undefined) {
    const badge = Number(values.badge);
    if (!Number.isInteger(badge) || badge < 0) throw new Usage("--badge is a whole number.");
    message.badge = badge;
  }
  return message;
}

/** One line for a person: what happened and what to do about it. */
function summary(r: Result): string {
  if (r.ok) return `Sent${r.id ? ` (${r.id})` : ""}.${r.env ? ` The token belongs to APNs' ${r.env} environment: store that.` : ""}`;
  if (r.skipped) return `Not sent: ${r.reason}.`;
  const why = r.reason ?? `HTTP ${r.status}`;
  if (r.dead) return `Not sent: ${why}. The device is gone: a server would delete it.`;
  if (r.config) return `Not sent: ${why}. Something on our side is wrong (a key, the team, the bundle id, the project).`;
  if (r.retryable) return `Not sent: ${why}. Worth trying again${r.retryAfter ? ` in ${r.retryAfter} s` : " later"}.`;
  return `Not sent: ${why}.`;
}
