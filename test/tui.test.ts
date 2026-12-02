import { test } from "node:test";
import assert from "node:assert/strict";
import {
  appItems, appsHeader, appsScreen, checked, checklist, choice, chosen, hostOptions, hostScreen, pick, plain, press, providerItems, providersScreen,
  stepScreen, summaryScreen, welcomeScreen, type Checklist, type Choice, type Key,
} from "../src/tui.ts";
import type { App } from "../src/apps.ts";

const k = (name: string, ctrl = false): Key => ({ name, ctrl, sequence: name });

/** The keys pressed one after another, and how it was left. */
function keys(state: Checklist, ...names: (string | Key)[]) {
  let done: string | undefined;
  for (const n of names) {
    const r = press(state, typeof n === "string" ? k(n) : n);
    state = r.state;
    done = r.done;
  }
  return { state, done };
}

test("the checklist starts on the first platform, nothing checked, Windows disabled", () => {
  const s = checklist(providerItems([]));
  assert.equal(s.cursor, 0);
  assert.deepEqual(checked(s), []);
  assert.deepEqual(s.items.map((i) => [i.id, Boolean(i.disabled), i.note]), [
    ["apns", false, undefined],
    ["fcm", false, undefined],
    ["web", false, undefined],
    ["wns", true, "coming soon"],
  ]);
  // A list that starts with a disabled item starts past it.
  assert.equal(checklist([{ id: "a", label: "A", detail: "", disabled: true, checked: false }, { id: "b", label: "B", detail: "", checked: false }]).cursor, 1);
});

test("↑/↓ and j/k move past what is disabled, and round the ends", () => {
  const s = checklist(providerItems([]));
  assert.equal(keys(s, "down").state.cursor, 1);
  assert.equal(keys(s, "j", "j").state.cursor, 2);
  assert.equal(keys(s, "down", "down", "down").state.cursor, 0, "Windows is skipped, and the end wraps to the start");
  assert.equal(keys(s, "up").state.cursor, 2, "up from the first goes to the last that can be checked");
  assert.equal(keys(s, "k", "k").state.cursor, 1);
});

test("space checks and unchecks; a disabled item can't be", () => {
  const s = checklist(providerItems([]));
  assert.deepEqual(checked(keys(s, "space", "down", "down", "space").state), ["apns", "web"]);
  assert.deepEqual(checked(keys(s, "space", "space").state), []);
  const onWindows: Checklist = { ...s, cursor: 3 };
  assert.deepEqual(keys(onWindows, "space").state.items, s.items);
});

test("Enter confirms what is checked; with none, a hint and it stays", () => {
  const s = checklist(providerItems([]));
  const none = keys(s, "return");
  assert.equal(none.done, undefined);
  assert.match(none.state.hint ?? "", /space/);
  assert.equal(keys(s, "return", "down").state.hint, undefined, "the hint goes with the next key");
  const some = keys(s, "down", "space", "return");
  assert.equal(some.done, "confirm");
  assert.deepEqual(checked(some.state), ["fcm"]);
});

test("q and Esc quit, Ctrl-C interrupts, anything else does nothing", () => {
  const s = checklist(providerItems([]));
  assert.equal(keys(s, "q").done, "quit");
  assert.equal(keys(s, "escape").done, "quit");
  assert.equal(keys(s, k("c", true)).done, "interrupt");
  assert.equal(keys(s, "c").done, undefined);
  assert.deepEqual(keys(s, "x", "tab", { sequence: "?" }).state, s);
});

test("a configured platform says so and starts unchecked", () => {
  const s = checklist(providerItems(["apns", "web"]));
  assert.deepEqual(s.items.map((i) => i.note), ["configured", undefined, "configured", "coming soon"]);
  assert.deepEqual(checked(s), []);
  const text = providersScreen(s, false, ".env");
  assert.match(text, /\[ \] Apple .*configured/);
  assert.match(text, /\[-\] Windows .*coming soon/);
  assert.match(text, /keeps its keys unless you check it/);
});

test("the screens: plain text without colour, the same text with it", () => {
  const s = keys(checklist(providerItems([])), "space", "down", "down", "space").state;
  for (const [mono, color] of [
    [welcomeScreen(false), welcomeScreen(true)],
    [providersScreen(s, false, ".env"), providersScreen(s, true, ".env")],
    [stepScreen("fcm", 2, 3, false), stepScreen("fcm", 2, 3, true)],
    [summaryScreen(["apns"], ["fcm"], false), summaryScreen(["apns"], ["fcm"], true)],
  ]) {
    assert.ok(!mono!.includes("\x1b"), "NO_COLOR: no escape codes");
    assert.notEqual(mono, color);
    assert.equal(plain(color!), mono);
  }
  const welcome = welcomeScreen(false);
  assert.match(welcome, /MIT/);
  assert.match(welcome, /github\.com\/guillecura\/direct-push/);
  assert.match(welcome, /by Guille Cura .* whitebear\.io .* cura\.is/);
  assert.match(welcome, /Enter to start · q to quit/);
  assert.match(welcome, /▟████▙/, "the bear, where there's room");
  assert.doesNotMatch(welcomeScreen(false, 60), /▟████▙/, "and only there");
  assert.match(providersScreen(s, false, ".env"), /› \[x\] Web/);
  assert.match(stepScreen("fcm", 2, 3, false), /Android · 2 of 3/);
  assert.match(summaryScreen(["apns"], ["fcm"], false), /^Done\n✓ Apple: set up\.\n✗ Android: left out/m);
});

/** The keys pressed on a choice, one after another. */
function picks(state: Choice, ...names: (string | Key)[]) {
  let done: string | undefined;
  for (const n of names) {
    const r = pick(state, typeof n === "string" ? k(n) : n);
    state = r.state;
    done = r.done;
  }
  return { state, done };
}

test("where the server runs: starts on what the folder suggests, or Later; moves round the ends; a number jumps", () => {
  const s = choice(hostOptions(), "later");
  assert.equal(chosen(s), "later");
  assert.equal(chosen(choice(hostOptions("supabase"), "supabase")), "supabase");
  assert.equal(hostOptions("workers").find((o) => o.id === "workers")!.note, "found here");
  assert.equal(chosen(picks(s, "down").state), "server", "down from the last wraps to the first");
  assert.equal(chosen(picks(s, "up", "k").state), "supabase");
  assert.equal(chosen(picks(s, "j", "j", "j").state), "workers");
  assert.equal(chosen(picks(s, { name: undefined, sequence: "2" }).state), "supabase");
  assert.equal(picks(s, { name: undefined, sequence: "9" }).state.cursor, s.cursor, "past the last: nothing");
  assert.equal(picks(s, "down", "return").done, "confirm");
  assert.equal(picks(s, "q").done, "quit");
  assert.equal(picks(s, "escape").done, "quit");
  assert.equal(picks(s, k("c", true)).done, "interrupt");
  assert.deepEqual(picks(s, "space", "x").state, s);
});

const APPS: App[] = [
  { kind: "web", dir: "web", via: "package.json (vite)" },
  { kind: "android", dir: "android", via: "settings.gradle.kts" },
  { kind: "apple", dir: ".", via: "Acme.xcodeproj" },
];

test("the apps checklist: all checked to start, and Enter with none goes on (an offer, not a choice to make)", () => {
  const s: Checklist = { ...checklist(appItems(APPS)), allowNone: true };
  assert.deepEqual(checked(s), ["web:web", "android:android", "apple:."]);
  const none = keys(s, "space", "down", "space", "down", "space", "return");
  assert.equal(none.done, "confirm");
  assert.deepEqual(checked(none.state), []);
  assert.deepEqual(checked(keys(s, "down", "space").state), ["web:web", "apple:."]);
});

test("the new screens: plain text without colour, the same text with it", () => {
  const host = picks(choice(hostOptions("supabase"), "supabase"), "down").state;
  const apps = keys({ ...checklist(appItems(APPS)), allowNone: true }, "down", "space").state;
  for (const [mono, color] of [
    [hostScreen(host, false, ".env"), hostScreen(host, true, ".env")],
    [appsScreen(apps, false), appsScreen(apps, true)],
    [appsHeader(APPS, false), appsHeader(APPS, true)],
  ]) {
    assert.ok(!mono!.includes("\x1b"));
    assert.notEqual(mono, color);
    assert.equal(plain(color!), mono);
  }
  const text = hostScreen(host, false, ".env");
  assert.match(text, /^Where does your server run\?$/m);
  assert.match(text, /^ {4}Supabase Edge Functions +supabase secrets set +found here$/m);
  assert.match(text, /^ {2}› Cloudflare Workers +wrangler secret bulk$/m);
  assert.match(text, /↑\/↓ move · Enter choose · q quit/);
  const list = appsScreen(apps, false);
  assert.match(list, /^direct-push app · /m);
  assert.match(list, /^ {4}\[x\] Web +web\/ +package\.json \(vite\)$/m);
  assert.match(list, /^ {2}› \[ \] Android +android\/ +settings\.gradle\.kts$/m);
  assert.match(list, /^ {4}\[x\] iOS, macOS +\.\/ +Acme\.xcodeproj$/m);
});
