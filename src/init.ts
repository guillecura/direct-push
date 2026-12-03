/**
 * `direct-push init`: the keys a new project needs, asked one platform at a time, checked, and written to an env
 * file (`.env` unless told otherwise) under the names `pushFromEnv` reads. What is there already is kept unless the
 * person says otherwise; nothing secret is ever printed, only the names.
 *
 * Each key is checked as it comes: the .p8 must sign, the service account must be one, and (unless `--no-check`)
 * each goes to its service once, with a token that can't be a device's, to hear whether the key itself is taken.
 * APNs answers BadDeviceToken to a key it accepts and InvalidProviderToken to one it doesn't; FCM, INVALID_ARGUMENT
 * or UNREGISTERED to a project it lets in, and 401/403 otherwise.
 *
 * Values go in as base64 of the file, one line each: every env-file reader (Node, Deno, `supabase secrets set
 * --env-file`, `wrangler secret bulk`) takes that, where a PEM's line breaks or a JSON's quotes trip some of them.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { base64, utf8 } from "./senders/base64.ts";
import { importSigner } from "./senders/jwt.ts";
import { serviceAccount } from "./senders/fcm.ts";
import { createPush, generateVapidKeys, pushFromEnv, type Device, type EnvPushOptions } from "./node.ts";
import { offerSkill } from "./skill.ts";

export type Platform = "apns" | "fcm" | "web";

/** How a line the setup says reads: plain unless it is good news, worth a look, or a failure. */
export type Tone = "ok" | "note" | "bad" | "dim" | "code";

export interface InitIO {
  /** One question; the answer as typed (empty for the default). */
  ask(question: string): Promise<string>;
  /** A line; `tone` says whether it is good news, worth a look or a failure, for a terminal to colour. */
  say(line: string, tone?: Tone): void;
  /** Before a platform's questions, the nth of so many chosen: where a wizard clears its screen and heads it. */
  section?(platform: Platform, n: number, of: number): void;
  /** Before the end (the server's own secrets, what was written, what next): the platforms set up and those left out. */
  summary?(set: Platform[], left: Platform[]): void;
  /** Where the server runs, on a screen of its own (`here`, what the folder looks like, chosen); without it, a numbered question. */
  host?(here: Host | undefined): Promise<Host>;
}

/** Where the server runs, which says how the env file gets to it. */
export type Host = "server" | "supabase" | "workers" | "later";

export const HOSTS: readonly { id: Host; label: string; detail: string }[] = [
  { id: "server", label: "My own server or VPS", detail: "it reads the env file: nothing to upload" },
  { id: "supabase", label: "Supabase Edge Functions", detail: "supabase secrets set" },
  { id: "workers", label: "Cloudflare Workers", detail: "wrangler secret bulk" },
  { id: "later", label: "Later / other", detail: "the ways to do it, printed" },
];

/** Thrown by a screen left with q (code 0) or Ctrl-C (130): nothing is written. */
export class Stopped extends Error {
  readonly code: number;
  constructor(code: number) {
    super("stopped");
    this.code = code;
  }
}

/** How commands are found and run; a test gives its own. */
export interface System {
  /** Whether the command is installed. */
  has(command: string): boolean;
  /** Runs it in `cwd` with nothing on the terminal: the exit code, and what it said (for a summary, never shown whole). */
  run(command: string, args: readonly string[], cwd: string): Promise<{ code: number | null; output: string }>;
}

export const system: System = {
  has: (command) => !spawnSync(command, ["--version"], { stdio: "ignore", shell: process.platform === "win32" }).error,
  run: (command, args, cwd) =>
    new Promise((resolve) => {
      const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], shell: process.platform === "win32" });
      let output = "";
      child.stdout.on("data", (c: Buffer) => (output += c.toString()));
      child.stderr.on("data", (c: Buffer) => (output += c.toString()));
      child.on("error", (e) => resolve({ code: null, output: e.message }));
      child.on("close", (code) => resolve({ code, output }));
    }),
};

export interface InitOptions {
  envFile: string;
  /** Send each key to its service once to see it's taken. On unless `--no-check`. */
  check: boolean;
  /**
   * The platforms to set up, chosen beforehand (a wizard's checklist): those are asked for, a configured one
   * replaced, and the rest left as they are. Without it, each platform is a yes or no question.
   */
  platforms?: Platform[];
  /** The folder the server's project is in: where supabase/ or a wrangler file is looked for, and the commands run. */
  cwd?: string;
  system?: System;
}

const APNS_KEYS = ["APNS_KEY_ID", "APNS_TEAM_ID", "APNS_PRIVATE_KEY", "APNS_BUNDLE_ID"] as const;
const FCM_KEYS = ["FCM_SERVICE_ACCOUNT"] as const;
const WEB_KEYS = ["VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "VAPID_SUBJECT"] as const;
const KEYS: Record<Platform, readonly string[]> = { apns: APNS_KEYS, fcm: FCM_KEYS, web: WEB_KEYS };

/** A token no device has: the service rejects it after it has judged the key, which is all this wants to hear. */
const NO_DEVICE: Record<"apns" | "fcm", Device> = {
  apns: { platform: "apns", token: "0".repeat(64), env: "production" },
  fcm: { platform: "fcm", token: "direct-push-init-check" },
};

/** The platforms the env file has every key of. */
export function configured(envFile: string): Platform[] {
  const env = readEnvFile(envFile);
  return (Object.keys(KEYS) as Platform[]).filter((p) => KEYS[p].every((k) => env[k]));
}

export async function init(io: InitIO, o: InitOptions): Promise<number> {
  const env = readEnvFile(o.envFile);
  const out: Record<string, string> = {};
  const steps = o.platforms && (Object.keys(KEYS) as Platform[]).filter((p) => o.platforms!.includes(p));
  if (!steps) io.say(`The keys go to ${o.envFile}${Object.keys(env).length ? " (what it has stays unless you replace it)" : ""}.`);
  /** Whether to set this one up: as chosen beforehand (its section opened), or asked. */
  const wants = async (p: Platform, name: string) => {
    if (!steps) return choose(io, name, KEYS[p].every((k) => env[k]));
    if (!steps.includes(p)) return false;
    io.section?.(p, steps.indexOf(p) + 1, steps.length);
    return true;
  };

  // APNs
  apns: if (await wants("apns", "APNs, for iOS and macOS")) for (;;) {
    const path = await required(io, "The .p8 key file (Certificates, Identifiers & Profiles › Keys)", (p) =>
      existsSync(p) ? undefined : "no such file",
    );
    const pem = readFileSync(path, "utf8");
    try {
      await importSigner(pem, "ES256");
    } catch {
      io.say("  That file is not an APNs key (a .p8 with a PRIVATE KEY inside).", "bad");
      if (await again(io)) continue;
      break apns;
    }
    const guess = /^AuthKey_([A-Z0-9]{10})\.p8$/.exec(basename(path))?.[1];
    const id10 = (v: string) => (/^[A-Z0-9]{10}$/.test(v) ? undefined : "10 letters and digits");
    out.APNS_KEY_ID = await required(io, "Key ID", id10, guess);
    out.APNS_TEAM_ID = await required(io, "Team ID (Membership details)", id10);
    out.APNS_BUNDLE_ID = await required(io, "The app's bundle id", (v) => (/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(v) ? undefined : "like com.example.app"));
    const apnsVars = { ...out, APNS_PRIVATE_KEY: base64(utf8(pem)) };
    if (o.check && !(await works(io, "apns", apnsVars))) {
      for (const k of APNS_KEYS) delete out[k];
      if (await again(io)) continue;
      break apns;
    }
    out.APNS_PRIVATE_KEY = apnsVars.APNS_PRIVATE_KEY;
    break;
  }

  // FCM
  fcm: if (await wants("fcm", "FCM, for Android")) for (;;) {
    const path = await required(io, "The service account's JSON key (Firebase › Project settings › Service accounts)", (p) =>
      existsSync(p) ? undefined : "no such file",
    );
    const text = readFileSync(path, "utf8");
    try {
      const sa = serviceAccount(text);
      await importSigner(sa.private_key, "RS256");
      io.say(`  Project ${sa.project_id}.`, "ok");
    } catch {
      io.say("  That file is not a service account's key (project_id, client_email and private_key).", "bad");
      if (await again(io)) continue;
      break fcm;
    }
    const fcmVars = { FCM_SERVICE_ACCOUNT: base64(utf8(text.trim())) };
    if (o.check && !(await works(io, "fcm", fcmVars))) {
      if (await again(io)) continue;
      break fcm;
    }
    out.FCM_SERVICE_ACCOUNT = fcmVars.FCM_SERVICE_ACCOUNT;
    break;
  }

  // Web Push
  if (await wants("web", "Web Push, for browsers")) {
    if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && (await yes(io, "  Keep the VAPID key pair you have (a new one voids every subscription)?", true))) {
      out.VAPID_PUBLIC_KEY = env.VAPID_PUBLIC_KEY;
      out.VAPID_PRIVATE_KEY = env.VAPID_PRIVATE_KEY;
    } else {
      const keys = await generateVapidKeys();
      out.VAPID_PUBLIC_KEY = keys.publicKey;
      out.VAPID_PRIVATE_KEY = keys.privateKey;
    }
    const subject = await required(
      io,
      "An email or https: address the push services can reach you at",
      (v) => (/^(mailto:)?[^\s@:]+@\S+$|^https:\/\/\S+$/.test(v) ? undefined : "you@example.com or https://example.com"),
      env.VAPID_SUBJECT,
    );
    out.VAPID_SUBJECT = subject.startsWith("https://") || subject.startsWith("mailto:") ? subject : `mailto:${subject}`;
    io.say(`  The page's subscribe() takes the public key: ${out.VAPID_PUBLIC_KEY}`);
  }

  // Where the server runs: asked now, acted on once the env file is written.
  const cwd = o.cwd ?? process.cwd();
  const host = await whereRuns(io, hostHere(cwd));

  if (io.summary) {
    const set = (Object.keys(KEYS) as Platform[]).filter((p) => KEYS[p].every((k) => out[k]));
    io.summary(set, (steps ?? []).filter((p) => !set.includes(p)));
  }

  // The server's own: /messages and /tick.
  io.say("");
  for (const [name, what] of [
    ["ADMIN_TOKEN", "for /messages, another backend queueing pushes"],
    ["CRON_SECRET", "for /tick, the scheduler"],
  ] as const) {
    if (!env[name]) {
      out[name] = base64url32();
      io.say(`${name}: a new one (${what}).`, "ok");
    }
  }

  if (Object.keys(out).length === 0) io.say("Nothing to change.");
  else {
    writeEnvFile(o.envFile, out);
    io.say(`Written to ${o.envFile}: ${Object.keys(out).join(", ")}.`, "ok");
    if (!gitignored(o.envFile)) io.say(`Keep ${o.envFile} out of the repository (.gitignore): it holds the keys.`, "note");
  }
  io.say("");
  await deliver(io, host, { envFile: o.envFile, cwd, system: o.system ?? system });

  // The apps are elsewhere, as often as not: they get their own command, and the two values it asks for.
  const vapid = out.VAPID_PUBLIC_KEY ?? env.VAPID_PUBLIC_KEY;
  io.say(
    [
      "",
      "In each app's folder: npx direct-push app",
      "  It asks for your server's URL (…/push)" + (vapid ? ` and, for the web, the VAPID public key: ${vapid}` : "."),
      "And try a device: npx direct-push send --apns TOKEN (or --fcm, --web) --env " + o.envFile,
    ].join("\n"),
  );
  await offerSkill(io, { cwd });
  return 0;
}

/** Where the server runs, as this folder suggests: a Supabase project, a Worker. */
export function hostHere(cwd: string): Host | undefined {
  if (existsSync(join(cwd, "supabase", "config.toml"))) return "supabase";
  if (WRANGLER.some((f) => existsSync(join(cwd, f)))) return "workers";
  return undefined;
}

const WRANGLER = ["wrangler.toml", "wrangler.jsonc", "wrangler.json"];

/** The wizard's screen, or a numbered question; Enter takes what the folder suggests, or Later. */
async function whereRuns(io: InitIO, here: Host | undefined): Promise<Host> {
  if (io.host) return io.host(here);
  const fallback = HOSTS.findIndex((h) => h.id === (here ?? "later")) + 1;
  io.say("");
  io.say("Where does your server run?");
  HOSTS.forEach((h, i) => io.say(`  ${i + 1}  ${h.label}`));
  for (;;) {
    const a = (await io.ask(`Number [${fallback}]: `)).trim();
    const n = a === "" ? fallback : Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= HOSTS.length) return HOSTS[n - 1]!.id;
  }
}

/**
 * The env file taken to where the server runs: said how for a server of one's own; for Supabase and Workers, the
 * command shown, and run when its CLI and project are there and the person says yes. What the command prints is
 * never shown whole (it could echo a value): only whether it worked, and a line of why not, with the values blanked.
 */
export async function deliver(io: InitIO, host: Host, o: { envFile: string; cwd: string; system: System }) {
  const file = o.envFile;
  if (host === "server") {
    io.say(
      [
        "Your own server reads " + file + "; nothing to upload.",
        `  Copy ${file} next to the server and start it with node --env-file=${file} server.js`,
        `  (deno run --env-file=${file} …, bun --env-file=${file} …). Keep it out of git.`,
      ].join("\n"),
    );
    return;
  }
  if (host === "later") {
    io.say(
      [
        "Then, where the server runs:",
        `  Node, Deno or Bun on your own machine   it reads ${file} (node --env-file=${file}, deno --env-file=${file})`,
        `  Supabase                                supabase secrets set --env-file ${file}`,
        `  Cloudflare Workers                      npx wrangler secret bulk ${file}`,
      ].join("\n"),
    );
    return;
  }
  const [command, ...args] = host === "supabase" ? ["supabase", "secrets", "set", "--env-file", file] : ["npx", "wrangler", "secret", "bulk", file];
  const line = [command, ...args].join(" ");
  const name = host === "supabase" ? "Supabase" : "Cloudflare";
  let missing: string | undefined;
  if (host === "supabase") {
    if (!o.system.has("supabase")) missing = "the Supabase CLI isn't installed (supabase.com/docs/guides/cli)";
    else if (!existsSync(join(o.cwd, "supabase", "config.toml")) && (await o.system.run("supabase", ["projects", "list"], o.cwd)).code !== 0) {
      missing = "this folder isn't a Supabase project (supabase init, supabase link) and the CLI isn't signed in";
    }
  } else if (!WRANGLER.some((f) => existsSync(join(o.cwd, f)))) missing = "there is no wrangler.toml here: run it in the Worker's folder";
  io.say(`${name}: ${line}`);
  if (missing) {
    io.say(`  Not run: ${missing}. Run it once it is.`, "note");
    return;
  }
  io.say(`  It sends every line of ${file} as a secret (the values aren't shown).`);
  if (!(await yes(io, "  Run it now?", true))) {
    io.say("  Not run: it's above, for when you want it.");
    return;
  }
  const r = await o.system.run(command!, args, o.cwd);
  if (r.code === 0) io.say(`  Done: ${name} has the secrets.`, "ok");
  else io.say(`  It failed${r.code === null ? "" : ` (exit ${r.code})`}: ${gist(r.output, Object.values(readEnvFile(file)))}`, "bad");
}

/**
 * One line of what a command said, for a failure: the one that says error, or the last; the values in the env file,
 * and anything that looks like a key, blanked; cut short.
 */
export function gist(output: string, values: readonly string[]): string {
  const lines = plainText(output).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let line = lines.find((l) => /error|failed|not|invalid|unauthori[sz]ed/i.test(l)) ?? lines.at(-1) ?? "no output";
  for (const v of values) if (v.length >= 6) line = line.split(v).join("…");
  line = line.replace(/[A-Za-z0-9+/_=-]{32,}/g, "…");
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

const plainText = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

/** Asks whether to set this platform up; one already configured defaults to keeping it as is. */
async function choose(io: InitIO, name: string, configured: boolean): Promise<boolean> {
  io.say("");
  if (configured) return yes(io, `${name}: configured. Replace its keys?`, false);
  return yes(io, `${name}?`, true);
}

/** After a key that didn't work: try other values, or leave this platform out (nothing of it is written). */
const again = (io: InitIO) => yes(io, "  Enter them again? (no leaves this platform out)", true);

export async function yes(io: Pick<InitIO, "ask">, question: string, fallback: boolean): Promise<boolean> {
  for (;;) {
    const a = (await io.ask(`${question} ${fallback ? "[Y/n]" : "[y/N]"} `)).trim().toLowerCase();
    if (a === "") return fallback;
    if (["y", "yes", "s", "si", "sí"].includes(a)) return true;
    if (["n", "no"].includes(a)) return false;
  }
}

/** Asked until it is something; `fallback` for an empty answer. A file's path may come with quotes (a drag and drop). */
async function required(io: InitIO, question: string, wrong: (v: string) => string | undefined, fallback?: string): Promise<string> {
  for (;;) {
    const raw = (await io.ask(`  ${question}${fallback ? ` [${fallback}]` : ""}: `))
      .trim()
      .replace(/^(['"])(.*)\1$/, "$2")
      .replace(/^~(?=\/|$)/, homedir());
    const v = raw || fallback || "";
    const why = v ? wrong(v) : "required";
    if (!why) return v;
    io.say(`  ${why}.`, "bad");
  }
}

/** One send with a token no device has: the key is fine when the service turns down the token, not the key. */
async function works(io: InitIO, platform: "apns" | "fcm", vars: Record<string, string>): Promise<boolean> {
  const options: EnvPushOptions = pushFromEnv(vars);
  const push = createPush(platform === "apns" ? { apns: options.apns } : { fcm: options.fcm });
  const [r] = await push.send(NO_DEVICE[platform], { title: "direct-push init" });
  const name = platform === "apns" ? "Apple" : "Google";
  if (r && !r.ok && !r.config && !r.retryable) {
    io.say(`  ${name} took the key.`, "ok");
    return true;
  }
  if (r && !r.ok && r.retryable) {
    io.say(`  ${name} couldn't be asked (${r.reason ?? r.status}); the key is kept unchecked. Try npx direct-push send later.`, "note");
    return true;
  }
  const reason = String(r?.reason ?? r?.status);
  const hint =
    platform === "apns"
      ? "Check the Key ID, the Team ID and that the key has APNs on."
      : reason.startsWith("oauth")
        ? "Google doesn't know this key: it was deleted or the account was. Download a new one."
        : "Check the project has the Firebase Cloud Messaging API on.";
  io.say(`  ${name} refused it: ${reason}. ${hint}`, "bad");
  return false;
}

function base64url32(): string {
  return base64(crypto.getRandomValues(new Uint8Array(32))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** KEY=value lines, enough to tell what is set; values aren't needed beyond the VAPID pair and subject. */
export function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const env: Record<string, string> = {};
  for (const m of readFileSync(path, "utf8").matchAll(/^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)'|([^\n#]*))/gm)) {
    const value = (m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (value) env[m[1]!] = value;
  }
  return env;
}

/** Replaces the lines of the names given and appends the rest; every other line stays as it was. */
function writeEnvFile(path: string, vars: Record<string, string>) {
  const lines = existsSync(path) ? readFileSync(path, "utf8").replace(/\n$/, "").split("\n") : [];
  const left = new Map(Object.entries(vars));
  const kept = lines.map((line) => {
    const name = /^[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=/.exec(line)?.[1];
    if (!name || !left.has(name)) return line;
    const value = left.get(name)!;
    left.delete(name);
    return `${name}=${value}`;
  });
  for (const [name, value] of left) kept.push(`${name}=${value}`);
  writeFileSync(path, `${kept.join("\n")}\n`, { mode: 0o600 });
}

/** Whether git leaves the file out; outside a repository there is nothing to leave it out of. */
function gitignored(path: string): boolean {
  const r = spawnSync("git", ["check-ignore", "-q", path], { stdio: "ignore" });
  if (r.error) return true;
  // 0: ignored. 1: not ignored. 128: not a repository.
  return r.status !== 1;
}
