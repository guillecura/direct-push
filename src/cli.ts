#!/usr/bin/env node
/**
 *   direct-push init [--env .env] [--no-check]            the keys a project needs, asked step by step and checked,
 *                                                         and taken to where the server runs
 *   direct-push app [--url URL] [--vapid-public-key KEY]  the client added to the apps in this folder
 *   direct-push skill [--dir DIR]                         the coding agents' skill copied into this project
 *   direct-push vapid-keys [--json]                       a new VAPID key pair, for Web Push
 *   direct-push send --apns TOKEN | --fcm TOKEN | --web SUBSCRIPTION [message flags]
 *                                                         one push to one device, to see the keys work
 *
 * `send` reads the credentials from the environment under the names `pushFromEnv` knows (APNS_*, FCM_SERVICE_ACCOUNT,
 * VAPID_*), or from a file with `--env` (`--env-file` too, for a file that exists: Node reads that flag itself), and goes through `direct-push/node`: APNs over HTTP/2, the environment
 * learned when the token's isn't given. It prints the result as JSON, and exits 1 unless the service took the push.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { Stopped, configured, hostHere, init, type InitIO } from "./init.ts";
import { app, type AppIO } from "./apps.ts";
import { installSkill } from "./skill.ts";
import { Terminal, appsHeader, banner, chooseApps, chooseHost, choosePlatforms, stepScreen, style, summaryScreen } from "./tui.ts";
import { PUSH_SERVICES, apnsFetch, createPush, generateVapidKeys, pushFromEnv, type Device, type Message, type Result } from "./node.ts";

const HELP = `direct-push init [--env PATH] [--no-check]
  Asks which platforms (APNs, FCM, Web Push), takes the key files, checks each with Apple and Google (unless
  --no-check), makes the VAPID pair, ADMIN_TOKEN and CRON_SECRET, and writes them to PATH (.env by default).
  Then asks where the server runs: for Supabase or Cloudflare Workers it offers to upload PATH as secrets.

direct-push app [--url URL] [--vapid-public-key KEY] [--env PATH]
  Run in an app's folder: finds the web, Android and iOS/macOS projects under it, and adds the client to those
  checked (the web's service worker, JitPack and the Gradle dependency, the Swift package), once; the rest is
  printed as steps. URL is the server's (https://api.example.com/push); the VAPID public key is read from PATH
  (.env) when it is there, or asked. Without a terminal, every app found and the flags given, nothing is asked.

direct-push skill [--dir DIR]
  Copies the skill for coding agents (which import where, the wizards, and the rules that keep keys out of code)
  into .claude/skills/direct-push, where Claude Code reads it; --dir for another agent's folder (.agents/skills). A
  copy there that differs is replaced only after a yes. app and init offer it too. Or: npx skills add guillecura/direct-push

direct-push vapid-keys [--json]
  A new VAPID key pair for Web Push, as VAPID_PUBLIC_KEY= and VAPID_PRIVATE_KEY= lines (or JSON).

direct-push send (--apns TOKEN [--apns-env sandbox|production] | --fcm TOKEN | --web SUBSCRIPTION)
                 [--title TEXT] [--body TEXT] [--data JSON] [--url URL] [--image URL] [--badge N]
                 [--collapse-id ID] [--silent] [--env PATH]
  One push to one device. SUBSCRIPTION is the browser's PushSubscription as JSON ({ endpoint, keys }).
  The credentials come from the environment (or --env PATH):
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
        env: { type: "string" },
        // Node 24 reads --env-file anywhere on the command line, after the script too, and stops when the file isn't
        // there: so it's --env here, and --env-file stays for the files that exist.
        "env-file": { type: "string" },
        "no-check": { type: "boolean" },
        "vapid-public-key": { type: "string" },
        dir: { type: "string" },
      },
    });
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${HELP}`);
    process.exit(1);
  }
})();
const command = positionals[0];

if (values.help || (command !== "vapid-keys" && command !== "send" && command !== "init" && command !== "app" && command !== "skill")) {
  if (command && !values.help) console.error(`Unknown command: ${command}\n`);
  console.log(HELP);
  process.exit(values.help ? 0 : 1);
}

if (command === "app") {
  try {
    process.exitCode = await appCommand();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (command === "skill") {
  try {
    process.exitCode = await skillCommand();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (command === "init") {
  try {
    process.exitCode = await initCommand();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await apnsFetch.close();
  }
} else if (command === "vapid-keys") {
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

/**
 * The questions as lines. On a terminal readline draws the prompt, so editing the answer (a backspace) redraws the
 * question too; piped answers (a script, a test) are read line by line, since readline's question() drops the ones
 * that came early. The reader is made at the first question and closed before a screen with keys (`pause`), so a key
 * goes to one or the other, never both; the next question makes another.
 */
function lineReader(term: Terminal | undefined, o: { endIsEnter: boolean }) {
  let rl: ReturnType<typeof createInterface> | undefined;
  let lines: AsyncIterator<string> | undefined;
  const pause = () => {
    rl?.close();
    rl = undefined;
  };
  const ask = async (q: string) => {
    if (!rl) {
      rl = createInterface({ input: process.stdin, output: process.stderr, terminal: process.stdin.isTTY });
      // Ctrl-C at a question: the terminal back, and out as an interrupt would be.
      rl.on("SIGINT", () => {
        pause();
        term?.close();
        process.stderr.write("\ndirect-push: stopped, nothing written.\n");
        process.exit(130);
      });
      lines = rl[Symbol.asyncIterator]();
    }
    if (rl.terminal) {
      rl.setPrompt(q);
      rl.prompt();
      // What was typed ahead of the questions answers the first, after it like any typed answer.
      term?.replay();
    } else process.stderr.write(q);
    const next = await lines!.next();
    if (next.done) {
      // `app` without a terminal or answers: every default (each app found, the flags given).
      if (o.endIsEnter) {
        process.stderr.write("\n");
        return "";
      }
      throw new Error("init: no more answers");
    }
    return next.value;
  };
  return { ask, pause };
}

/**
 * On a terminal (stdin and stderr both), a wizard: the welcome and the checklist with keys, then a screen for each
 * platform's questions, where the server runs, and one for the end. Otherwise (a pipe, a script, a test) the same
 * questions as lines, each platform a yes or no.
 */
async function initCommand(): Promise<number> {
  const envFile = values.env ?? values["env-file"] ?? ".env";
  const check = !values["no-check"];
  const color = !process.env.NO_COLOR;
  const wizard = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const term = wizard ? new Terminal(process.stdin, process.stderr) : undefined;
  // Coloured only on a terminal: a pipe or a log file gets the words alone.
  const paint = style(color && Boolean(process.stderr.isTTY));
  const stopped = (code: number) => {
    term?.clear("");
    console.error("direct-push init: stopped, nothing written.");
    return code;
  };
  const reader = lineReader(term, { endIsEnter: false });
  try {
    let platforms: Awaited<ReturnType<typeof choosePlatforms>> | undefined;
    if (term) {
      // The screens with keys come before the line reader exists: no key goes to both.
      platforms = await choosePlatforms(term, { color, envFile, configured: configured(envFile) });
      if (platforms === "quit" || platforms === "interrupt") return stopped(platforms === "quit" ? 0 : 130);
    } else if (process.stderr.isTTY) {
      process.stderr.write(banner(color));
    }

    const io: InitIO = { ask: reader.ask, say: (line, tone) => console.error(tone ? paint[tone](line) : line) };
    if (term) {
      io.section = (p, n, of) => term.clear(stepScreen(p, n, of, color));
      io.summary = (set, left) => term.clear(summaryScreen(set, left, color));
      io.host = async (here) => {
        reader.pause();
        const host = await chooseHost(term, { color, envFile, here });
        if (host === "quit" || host === "interrupt") throw new Stopped(host === "quit" ? 0 : 130);
        return host;
      };
    }
    try {
      return await init(io, { envFile, check, platforms: Array.isArray(platforms) ? platforms : undefined });
    } catch (error) {
      if (error instanceof Stopped) return stopped(error.code);
      throw error;
    }
  } finally {
    reader.pause();
    term?.close();
  }
}

/** `direct-push skill`: the package's skill copied into this project (a yes before replacing a copy that differs). */
async function skillCommand(): Promise<number> {
  const paint = style(!process.env.NO_COLOR && Boolean(process.stderr.isTTY));
  const reader = lineReader(undefined, { endIsEnter: true });
  try {
    return await installSkill({ ask: reader.ask, say: (line, tone) => console.error(tone ? paint[tone](line) : line) }, { cwd: process.cwd(), dir: values.dir });
  } finally {
    reader.pause();
  }
}

/** `direct-push app`: the apps checklist with keys on a terminal, plain questions otherwise; works with no keys at all. */
async function appCommand(): Promise<number> {
  const color = !process.env.NO_COLOR;
  const wizard = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  const term = wizard ? new Terminal(process.stdin, process.stderr) : undefined;
  const paint = style(color && Boolean(process.stderr.isTTY));
  const reader = lineReader(term, { endIsEnter: true });
  const io: AppIO = { ask: reader.ask, say: (line, tone) => console.error(tone ? paint[tone](line) : line) };
  if (term) {
    io.apps = async (found) => {
      const apps = await chooseApps(term, found, { color });
      if (apps === "quit" || apps === "interrupt") throw new Stopped(apps === "quit" ? 0 : 130);
      return apps;
    };
    io.chosen = (apps) => term.clear(appsHeader(apps, color));
  }
  try {
    return await app(io, {
      cwd: process.cwd(),
      url: values.url,
      vapidPublicKey: values["vapid-public-key"],
      envFile: values.env ?? values["env-file"],
    });
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    term?.clear("");
    console.error("direct-push app: stopped, nothing changed.");
    return error.code;
  } finally {
    reader.pause();
    term?.close();
  }
}

async function send(): Promise<number> {
  const device = deviceFromFlags();
  const message = messageFromFlags();
  const file = values.env ?? values["env-file"];
  if (file) loadEnvFile(file);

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
