import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { b64url, fromB64url } from "../src/senders/base64.ts";
import { decrypt, subscription } from "./fixtures.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** Runs the command as `npx direct-push` would, with only the environment given (none of this machine's). */
function run(args: string[], env: Record<string, string> = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH ?? "", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** The pair works: it imports as a P-256 key and what it signs verifies with the public half. */
async function works(publicKey: string, privateKey: string) {
  const point = fromB64url(publicKey);
  assert.equal(point.length, 65);
  assert.equal(point[0], 4, "an uncompressed point, what the browser's applicationServerKey takes");
  assert.equal(fromB64url(privateKey).length, 32);
  const jwk = { kty: "EC", crv: "P-256", x: b64url(point.slice(1, 33)), y: b64url(point.slice(33)) };
  const signer = await crypto.subtle.importKey("jwk", { ...jwk, d: privateKey }, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const verifier = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const data = new TextEncoder().encode("vapid");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, data);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, verifier, signature, data));
}

test("vapid-keys prints a new working pair as two env lines, the advice on stderr", async () => {
  const a = await run(["vapid-keys"]);
  assert.equal(a.code, 0, a.stderr);
  const lines = a.stdout.trim().split("\n");
  assert.equal(lines.length, 2, "stdout is the keys and nothing else: `>> .env` works");
  const [pub, priv] = lines.map((l) => /^VAPID_(?:PUBLIC|PRIVATE)_KEY=([A-Za-z0-9_-]+)$/.exec(l)?.[1]);
  assert.ok(lines[0]!.startsWith("VAPID_PUBLIC_KEY=") && lines[1]!.startsWith("VAPID_PRIVATE_KEY="));
  await works(pub!, priv!);
  assert.match(a.stderr, /VAPID_SUBJECT/);

  const b = await run(["vapid-keys", "--json"]);
  assert.equal(b.code, 0);
  const keys = JSON.parse(b.stdout) as { publicKey: string; privateKey: string };
  assert.deepEqual(Object.keys(keys), ["publicKey", "privateKey"]);
  await works(keys.publicKey, keys.privateKey);
  assert.notEqual(keys.publicKey, pub, "a new pair every time");
});

test("--help, an unknown command, an unknown flag", async () => {
  const help = await run(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /direct-push vapid-keys/);
  assert.match(help.stdout, /direct-push send/);
  assert.match(help.stdout, /^direct-push skill \[--dir DIR\]/m);
  const none = await run([]);
  assert.equal(none.code, 1);
  assert.match(none.stdout, /direct-push send/);
  const unknown = await run(["launch"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /Unknown command: launch/);
  const flag = await run(["send", "--nope"]);
  assert.equal(flag.code, 1);
  assert.match(flag.stderr, /--nope/);
});

test("send says what is missing: a platform not configured, two devices, data that isn't an object", async () => {
  const fcm = await run(["send", "--fcm", "token"]);
  assert.equal(fcm.code, 1);
  assert.match(fcm.stderr, /FCM is not configured: set FCM_SERVICE_ACCOUNT/);
  assert.equal(fcm.stdout, "");
  const apns = await run(["send", "--apns", "ab".repeat(32)]);
  assert.match(apns.stderr, /APNs is not configured: set APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY and APNS_BUNDLE_ID/);
  const two = await run(["send", "--fcm", "a", "--apns", "b"]);
  assert.equal(two.code, 1);
  assert.match(two.stderr, /send takes one device/);
  const data = await run(["send", "--fcm", "a", "--data", "[1]"]);
  assert.match(data.stderr, /--data is a JSON object/);
  const wrong = await run(["send", "--fcm", "a"], { FCM_SERVICE_ACCOUNT: "not json" });
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /service account is not JSON/);
});

test("send --web pushes to the subscription with the keys from --env, and prints the result", async (t) => {
  const sub = await subscription();
  const received: { headers: Record<string, string | string[] | undefined>; body: Buffer }[] = [];
  const pushService = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201, { location: "https://push.example/m/1" }).end();
    });
  });
  await new Promise<void>((resolve) => pushService.listen(0, "127.0.0.1", resolve));
  t.after(() => pushService.close());
  const endpoint = `http://127.0.0.1:${(pushService.address() as AddressInfo).port}/send/abc`;

  const keys = JSON.parse((await run(["vapid-keys", "--json"])).stdout) as { publicKey: string; privateKey: string };
  const dir = mkdtempSync(join(tmpdir(), "direct-push-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, ".env");
  writeFileSync(envFile, `VAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\nVAPID_SUBJECT=mailto:team@example.com\n`);

  // As the browser hands it over: subscription.toJSON().
  const browser = { endpoint, expirationTime: null, keys: { p256dh: sub.device.p256dh, auth: sub.device.auth } };
  const r = await run(["send", "--web", JSON.stringify(browser), "--title", "Hola", "--data", '{"type":"test","n":1}', "--url", "/inbox", "--env", envFile]);
  assert.equal(r.code, 0, r.stderr);
  const result = JSON.parse(r.stdout) as { ok: boolean; status: number; id: string };
  assert.deepEqual([result.ok, result.status, result.id], [true, 201, "https://push.example/m/1"]);
  assert.match(r.stderr, /^Sent/);

  assert.equal(received.length, 1);
  const got = received[0]!;
  assert.equal(got.headers["content-encoding"], "aes128gcm");
  assert.match(String(got.headers.authorization), new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${keys.publicKey}$`));
  const read = await decrypt(new Uint8Array(got.body), sub.uaPublic, sub.uaPrivate, sub.auth);
  assert.deepEqual(JSON.parse(read.text), { title: "Hola", data: { type: "test", n: 1, url: "/inbox" }, url: "/inbox" });
});

/** `run` with answers typed in, one per line, in a folder of its own. */
function runIn(cwd: string, args: string[], answers: string[]) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { PATH: process.env.PATH ?? "" } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(answers.map((a) => `${a}\n`).join(""));
  });
}

test("init asks for each platform's keys, checks them, and writes them to the env file (keeping its other lines)", async () => {
  const { p8, serviceAccount } = await import("./fixtures.ts");
  const { pushFromEnv } = await import("../src/env.ts");
  const dir = mkdtempSync(join(tmpdir(), "direct-push-init-"));
  try {
    writeFileSync(join(dir, "AuthKey_ABC123DEFG.p8"), (await p8()).pem);
    writeFileSync(join(dir, "sa.json"), JSON.stringify((await serviceAccount("app-test")).account));
    writeFileSync(join(dir, ".env"), "DATABASE_URL=postgres://x\n");
    const r = await runIn(dir, ["init", "--no-check"], [
      "", "nope.p8", "AuthKey_ABC123DEFG.p8", "", "team", "TEAM123456", "com.example.app", // APNs: the key id guessed from the file's name
      "y", "'sa.json'",                                                                        // FCM, a dragged path in quotes
      "", "nope", "you@example.com",                                                           // Web Push: an email becomes mailto:
      "9", "",                                                                                 // where the server runs: Enter is Later
      "n",                                                                                     // the skill for coding agents
    ]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "", "nothing on stdout, and no secret anywhere in the output");
    assert.match(r.stderr, /no such file/);
    assert.match(r.stderr, /10 letters and digits/);
    assert.match(r.stderr, /Project app-test/);
    assert.match(r.stderr, /you@example.com or https/);
    assert.match(r.stderr, /Where does your server run\?\n  1  My own server or VPS/);
    assert.match(r.stderr, /supabase secrets set --env-file \.env/, "Later prints the three ways");
    assert.match(r.stderr, /In each app's folder: npx direct-push app\n.*VAPID public key: [\w-]{87}/);

    const text = readFileSync(join(dir, ".env"), "utf8");
    assert.ok(text.startsWith("DATABASE_URL=postgres://x\n"));
    const vars = Object.fromEntries(text.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    assert.equal(vars.APNS_KEY_ID, "ABC123DEFG");
    assert.equal(vars.APNS_TEAM_ID, "TEAM123456");
    assert.equal(vars.VAPID_SUBJECT, "mailto:you@example.com");
    assert.ok(vars.ADMIN_TOKEN && vars.CRON_SECRET);
    const o = pushFromEnv(vars);
    assert.ok(o.apns && o.fcm && o.web, "pushFromEnv reads all three back");
    assert.ok(!r.stderr.includes(vars.APNS_PRIVATE_KEY!) && !r.stderr.includes(vars.ADMIN_TOKEN!));

    // Again: everything is configured, so each defaults to keeping it, and nothing changes.
    const again = await runIn(dir, ["init", "--no-check"], ["", "", "", "1", "n"]);
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stderr, /Nothing to change/);
    assert.match(again.stderr, /Your own server reads \.env; nothing to upload/);
    assert.equal(readFileSync(join(dir, ".env"), "utf8"), text);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skill: copied into .claude/skills, said where; the same copy left; a different one replaced only after a yes; --dir for another agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "direct-push-skill-"));
  try {
    const shipped = readFileSync(new URL("../skills/direct-push/SKILL.md", import.meta.url), "utf8");
    const target = join(dir, ".claude", "skills", "direct-push", "SKILL.md");
    const first = await runIn(dir, ["skill"], []);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(first.stdout, "");
    assert.equal(first.stderr, "  ✓ The skill is in .claude/skills/direct-push/SKILL.md.\n    Claude Code reads it when a task calls for it.\n    Another agent's folder: npx direct-push skill --dir .agents/skills\n");
    assert.equal(readFileSync(target, "utf8"), shipped);
    assert.match((await runIn(dir, ["skill"], [])).stderr, /✓ \.claude\/skills\/direct-push\/SKILL\.md is there already, this version's\./);
    writeFileSync(target, shipped + "\nMy own note.\n");
    const kept = await runIn(dir, ["skill"], []);
    assert.match(kept.stderr, /\.claude\/skills\/direct-push\/SKILL\.md isn't this version's \(edited, or older\)\.\n {2}Replace it\? \[y\/N\]/);
    assert.match(kept.stderr, /Left as it is\./);
    assert.match(readFileSync(target, "utf8"), /My own note/, "Enter keeps it");
    const replaced = await runIn(dir, ["skill"], ["y"]);
    assert.match(replaced.stderr, /✓ The skill is in \.claude\/skills\/direct-push\/SKILL\.md\./);
    assert.equal(readFileSync(target, "utf8"), shipped);
    const other = await runIn(dir, ["skill", "--dir", ".agents/skills"], []);
    assert.equal(other.stderr, "  ✓ The skill is in .agents/skills/direct-push/SKILL.md.\n    An agent that reads skills from .agents/skills finds it there.\n");
    assert.equal(readFileSync(join(dir, ".agents", "skills", "direct-push", "SKILL.md"), "utf8"), shipped);
    const elsewhere = mkdtempSync(join(tmpdir(), "direct-push-skill-abs-"));
    try {
      await runIn(dir, ["skill", "--dir", elsewhere], []);
      assert.equal(readFileSync(join(elsewhere, "direct-push", "SKILL.md"), "utf8"), shipped);   // an absolute --dir is that folder
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the skill's layout is what npx skills add reads: skills/<name>/SKILL.md, its name the folder's, a description", () => {
  const text = readFileSync(new URL("../skills/direct-push/SKILL.md", import.meta.url), "utf8");
  const front = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? "";
  assert.match(front, /^name: direct-push$/m);
  const description = /^description: (.+)$/m.exec(front)?.[1] ?? "";
  assert.ok(description.length > 50 && description.length <= 1024, description);
});

test("app adds the client to the apps found, once: run again, it changes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "direct-push-app-"));
  try {
    mkdirSync(join(dir, "web", "public"), { recursive: true });
    writeFileSync(join(dir, "web", "package.json"), JSON.stringify({ dependencies: { react: "19" }, devDependencies: { vite: "7" } }));
    mkdirSync(join(dir, "android", "app"), { recursive: true });
    writeFileSync(join(dir, "android", "settings.gradle.kts"), 'dependencyResolutionManagement {\n    repositories {\n        google()\n    }\n}\ninclude(":app")\n');
    writeFileSync(join(dir, "android", "app", "build.gradle.kts"), 'plugins {\n    id("com.android.application")\n}\n\ndependencies {\n    implementation("androidx.core:core-ktx:1.15.0")\n}\n');
    writeFileSync(join(dir, ".env"), "VAPID_PUBLIC_KEY=" + "B".repeat(87) + "\nVAPID_PRIVATE_KEY=secret-private-value\n");

    const args = ["app", "--url", "https://api.acme.dev/push/"];
    // No terminal and no answers: every app found, the URL from the flag, the VAPID key from .env.
    const r = await runIn(dir, args, []);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /✓ web\/public\/sw\.js/);
    assert.match(r.stderr, /✓ android\/settings\.gradle\.kts/);
    assert.match(r.stderr, /✓ android\/app\/build\.gradle\.kts/);
    assert.match(r.stderr, /"https:\/\/api\.acme\.dev\/push\/devices"/);
    assert.match(r.stderr, new RegExp(`vapidPublicKey: "${"B".repeat(87)}",`));
    assert.ok(!r.stderr.includes("secret-private-value"));
    assert.match(r.stderr, /The direct-push skill for coding agents, in \.claude\/skills\/direct-push\/\? \[Y\/n\]/);
    assert.match(r.stderr, /✓ The skill is in \.claude\/skills\/direct-push\/SKILL\.md\./);
    assert.ok(existsSync(join(dir, ".claude", "skills", "direct-push", "SKILL.md")));
    const files = ["web/public/sw.js", "android/settings.gradle.kts", "android/app/build.gradle.kts"].map((f) => readFileSync(join(dir, f), "utf8"));
    assert.match(files[2]!, /implementation\("com\.github\.guillecura:direct-push:v\d+\.\d+\.\d+"\)/);

    const again = await runIn(dir, args, []);
    assert.equal(again.code, 0, again.stderr);
    assert.doesNotMatch(again.stderr, /^ *✓ (?!.*already there).*$/m);
    assert.match(again.stderr, /✓ android\/app\/build\.gradle\.kts \(already there\)/);
    assert.doesNotMatch(again.stderr, /skill/, "there already, the same: not offered again");
    assert.deepEqual(["web/public/sw.js", "android/settings.gradle.kts", "android/app/build.gradle.kts"].map((f) => readFileSync(join(dir, f), "utf8")), files);

    // Answered no to each: nothing changes. Nowhere with no app: says so, exits 1.
    const none = await runIn(dir, ["app"], ["n", "n"]);
    assert.match(none.stderr, /No app chosen/);
    const empty = mkdtempSync(join(tmpdir(), "direct-push-app-"));
    const nothing = await runIn(empty, ["app"], []);
    rmSync(empty, { recursive: true, force: true });
    assert.equal(nothing.code, 1);
    assert.match(nothing.stderr, /No app found here/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
