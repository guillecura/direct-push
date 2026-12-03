/**
 * `direct-push app`: the apps under the folder it runs in, and the client added to each one checked. Its own command,
 * not a step of `init`: init runs where the server is, and the apps are most often in folders (repositories) of their
 * own. It needs no keys, only the server's URL and, for the web, the VAPID public key (public: the page has it).
 *
 * Only what can't go wrong is done here, and only when it isn't there yet, so running init again changes nothing:
 * the web's service worker written, JitPack and the dependency added to Gradle, the package added to a
 * Package.swift. The rest (the code that calls the client, a pbxproj that Xcode owns) comes out as steps to follow,
 * with the VAPID key and the server's URL already in them.
 *
 * The edits are text, not a parser: each finds the block it adds to, and when it can't tell where that is it leaves
 * the file alone and says what to add instead.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { readEnvFile, yes, type InitIO } from "./init.ts";
import { offerSkill } from "./skill.ts";

export type AppKind = "web" | "android" | "apple";

export interface App {
  kind: AppKind;
  /** The project's folder, relative to where init runs ("." for that one). */
  dir: string;
  /** What gave it away: "package.json (vite)", "settings.gradle.kts", "Package.swift", "Acme.xcodeproj". */
  via: string;
}

export interface AppSetup {
  /** The folder init runs in: `dir`s are relative to it, and so are the paths reported. */
  root: string;
  /** This package's version: the JitPack tag (vX.Y.Z) and the Swift package's lowest version. */
  version: string;
  vapidPublicKey?: string;
  /** The server's base URL (…/push); the snippets keep a placeholder without it. */
  serverUrl?: string;
  /** direct-push/sw as built; read from the package when not given. */
  swSource?: string;
}

export interface AppResult {
  changed: string[];
  /** Files that already had what this adds. */
  unchanged: string[];
  /** What is left to do by hand, as lines to print. */
  steps: string[];
}

export const REPO = "https://github.com/guillecura/direct-push";
/** This package's version, from its package.json (one folder up from src/ and dist/ alike). */
export const VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
export const PLACEHOLDER_URL = "https://api.example.com/push";
const ARTIFACT = "com.github.guillecura:direct-push";

/** Folders no app lives in, or too big to look through: dependencies, builds, caches. */
const SKIP = new Set(["node_modules", "build", "dist", "out", "target", "Pods", "DerivedData", "vendor", "coverage", "bower_components"]);

/** Front-end frameworks, by the package that tells: the first one found names the project. */
const FRONTEND = [
  "next", "nuxt", "@sveltejs/kit", "svelte", "astro", "@remix-run/react", "@angular/core", "vue", "solid-js", "preact",
  "react", "lit", "@builder.io/qwik", "vite", "parcel", "webpack",
];

/** The apps under `root`, at most three folders down: web, Android and Apple projects, by the files they all have. */
export function findApps(root: string, depth = 3): App[] {
  const found: App[] = [];
  const visit = (dir: string, level: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(entries.map((e) => e.name));
    const rel = relative(root, dir).split("\\").join("/") || ".";
    const xcode = entries.find((e) => e.isDirectory() && e.name.endsWith(".xcodeproj"));
    if (xcode) found.push({ kind: "apple", dir: rel, via: xcode.name });
    else if (names.has("Package.swift") && !ownPackage(join(dir, "Package.swift"))) found.push({ kind: "apple", dir: rel, via: "Package.swift" });
    const settings = ["settings.gradle.kts", "settings.gradle"].find((n) => names.has(n));
    if (settings) found.push({ kind: "android", dir: rel, via: settings });
    const web = webProject(dir, names);
    if (web) found.push({ kind: "web", dir: rel, via: web });
    if (level >= depth) return;
    for (const e of entries) {
      // A bundle (.xcodeproj, .app) is a folder too, and so is everything hidden (.git, .gradle, .next).
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name) || /\.(xcodeproj|xcworkspace|app|framework)$/.test(e.name)) continue;
      visit(join(dir, e.name), level + 1);
    }
  };
  visit(root, 0);
  return found;
}

/** A web front end: a package.json with a framework in it (not React Native's, which is no web page), or an index.html. */
function webProject(dir: string, names: Set<string>): string | undefined {
  if (names.has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>;
      const deps = { ...pkg.dependencies, ...pkg.devDependencies };
      if (!deps["react-native"] && !deps.expo) {
        const framework = FRONTEND.find((f) => deps[f]);
        if (framework) return `package.json (${framework})`;
      }
    } catch {
      // Not JSON: not a project this can read.
    }
  }
  return names.has("index.html") ? "index.html" : undefined;
}

/** This repository's own Package.swift: the client itself, not an app that uses it. */
function ownPackage(path: string): boolean {
  return /name:\s*"DirectPush"/.test(readFileSync(path, "utf8"));
}

/** What `kind` is called on a screen. */
export const KIND_LABEL: Record<AppKind, string> = { web: "Web", android: "Android", apple: "iOS, macOS" };

/** The client added to one app: the files changed, and the steps left. */
export function addToApp(app: App, o: AppSetup): AppResult {
  const r: AppResult = { changed: [], unchanged: [], steps: [] };
  if (app.kind === "web") web(app, o, r);
  else if (app.kind === "android") android(app, o, r);
  else apple(app, o, r);
  return r;
}

const devicesUrl = (o: AppSetup) => `${(o.serverUrl || PLACEHOLDER_URL).replace(/\/+$/, "")}/devices`;

/** Writes the file when its text is new; `edit` gets what is there (or undefined) and gives the text, or undefined to leave it. */
function update(o: AppSetup, r: AppResult, path: string, edit: (text: string | undefined) => string | undefined) {
  const full = join(o.root, path);
  const before = existsSync(full) ? readFileSync(full, "utf8") : undefined;
  const after = edit(before);
  const shown = path.split("\\").join("/");
  if (after === undefined || after === before) {
    if (before !== undefined) r.unchanged.push(shown);
    return;
  }
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, after);
  r.changed.push(shown);
}

// The web: a service worker the page registers, and the code that subscribes.

const SW_MARK = "written by `npx direct-push app`";

/**
 * The service worker the page registers: direct-push/sw as built, its `export`s taken off so it is a classic worker
 * (a module worker isn't in every browser), and the listeners after it. Served as it is, no bundler.
 */
export function serviceWorker(swSource: string, version: string): string {
  const code = swSource.replace(/^export (?=(async )?function |const |let |class )/gm, "");
  return [
    `// The service worker for Web Push, ${SW_MARK} (direct-push ${version}): direct-push/sw's code as`,
    "// built, then the listeners, which are yours to change. Served as it is: no imports, no bundler.",
    "",
    code.trimEnd(),
    "",
    "// What arrives is shown, and a tap opens (or focuses) the payload's data.url.",
    'self.addEventListener("push", (event) => onPush(event));',
    'self.addEventListener("notificationclick", (event) => onNotificationClick(event));',
    "",
  ].join("\n");
}

/** direct-push/sw's built code: next to this file once built, in dist/ when this runs from the sources. */
function builtWorker(): string | undefined {
  for (const url of [new URL("./sw.js", import.meta.url), new URL("../dist/sw.js", import.meta.url)]) {
    if (existsSync(url)) return readFileSync(url, "utf8");
  }
  return undefined;
}

/** Where the site's files are served from the root: public/ (Vite, Next, Astro, Nuxt), static/ (SvelteKit), or beside a lone index.html. */
function publicDir(app: App, root: string): string {
  const dir = join(root, app.dir);
  if (existsSync(join(dir, "public"))) return join(app.dir, "public");
  if (existsSync(join(dir, "static"))) return join(app.dir, "static");
  return app.via === "index.html" ? app.dir : join(app.dir, "public");
}

function web(app: App, o: AppSetup, r: AppResult) {
  const path = join(publicDir(app, o.root), "sw.js");
  const shown = path.split("\\").join("/");
  const source = o.swSource ?? builtWorker();
  let theirs = false;
  if (!source) r.steps.push(`direct-push/sw's built code wasn't found: write ${shown} as README › Connect an app shows.`);
  else
    update(o, r, path, (text) => {
      if (text === undefined) return serviceWorker(source, o.version);
      // A worker of the site's own: a page has one per scope, so the listeners go into it rather than beside it.
      theirs = !text.includes(SW_MARK);
      return undefined;
    });
  if (theirs) r.steps.push(`${shown} is the site's own worker: add direct-push/sw's listeners to it (README › Connect an app).`);
  r.steps.push(
    `npm install direct-push${app.dir === "." ? "" : ` (in ${app.dir})`}`,
    "Signed in, on a tap (Safari asks only then):",
    `  import { register, subscribe } from "direct-push/web";`,
    "  const device = await subscribe({",
    `      vapidPublicKey: "${o.vapidPublicKey ?? "VAPID_PUBLIC_KEY"}",`,
    `      serviceWorker: "/sw.js",`,
    "  });",
    `  await register("${devicesUrl(o)}", device, {`,
    "      headers: { Authorization: `Bearer ${token}` },",
    "  });",
  );
}

// Android: JitPack, the dependency, and the call in Application.onCreate.

function android(app: App, o: AppSetup, r: AppResult) {
  const tag = `v${o.version}`;
  const settings = join(app.dir, app.via);
  const kts = app.via.endsWith(".kts");
  const settingsText = readFileSync(join(o.root, settings), "utf8");

  // JitPack: in settings' dependencyResolutionManagement, or an older build's allprojects in the root build file.
  const rootBuild = join(app.dir, kts ? "build.gradle.kts" : "build.gradle");
  const repoIn = /dependencyResolutionManagement\s*\{/.test(settingsText) || !existsSync(join(o.root, rootBuild)) ? settings : rootBuild;
  let added = true;
  update(o, r, repoIn, (text) => {
    if (text === undefined) return undefined;
    const next = addJitpack(text, repoIn.endsWith(".kts"));
    added = next !== undefined;
    return next ?? undefined;
  });
  if (!added) r.steps.push(`Add JitPack to the repositories in ${repoIn.split("\\").join("/")}: ${kts ? 'maven("https://jitpack.io")' : "maven { url = 'https://jitpack.io' }"}`);

  // The dependency: in the version catalog when there is one, and the app module's build file.
  const module = appModule(o.root, app.dir, settingsText);
  const catalog = join(app.dir, "gradle", "libs.versions.toml");
  let notation = kts ? `implementation("${ARTIFACT}:${tag}")` : `implementation '${ARTIFACT}:${tag}'`;
  if (existsSync(join(o.root, catalog))) {
    let alias = "direct-push";
    update(o, r, catalog, (text) => {
      const had = text && catalogAlias(text);
      if (had) alias = had;
      return text === undefined || had ? undefined : addToCatalog(text, tag);
    });
    const accessor = `libs.${alias.replace(/[-_]/g, ".")}`;
    notation = kts ? `implementation(${accessor})` : `implementation ${accessor}`;
  }
  if (module) {
    update(o, r, module, (text) => (text === undefined ? undefined : addGradleDependency(text, notation)));
  } else r.steps.push(`Add to the app module's dependencies: ${notation}`);

  r.steps.push(
    "Firebase's google-services.json in the app module, with its plugin.",
    "In Application.onCreate:",
    `  DirectPush.register(this, "${devicesUrl(o)}") {`,
    `      mapOf("Authorization" to "Bearer \${session.token()}")`,
    "  }",
    "Android 13 and later ask, from an activity:",
    "  PermissionRequester(this).request { allowed -> }",
  );
}

/** The app module's build file, relative to root: the included module that applies the Android application plugin. */
function appModule(root: string, dir: string, settings: string): string | undefined {
  const included = [...settings.matchAll(/^\s*include\b(.*)$/gm)].flatMap((m) => [...m[1]!.matchAll(/["']:?([\w:.-]+)["']/g)].map((x) => x[1]!.replace(/:/g, "/")));
  for (const name of new Set([...included, "app"])) {
    for (const file of ["build.gradle.kts", "build.gradle"]) {
      const path = join(dir, name, file);
      if (existsSync(join(root, path)) && /com\.android\.application|android\.application/.test(readFileSync(join(root, path), "utf8"))) return path;
    }
  }
  return undefined;
}

/** JitPack added to the repositories block; undefined when there is none this can find, the text as it was when it has it. */
export function addJitpack(text: string, kts: boolean): string | undefined {
  if (text.includes("jitpack.io")) return text;
  const outer = /dependencyResolutionManagement\s*\{/.exec(text) ?? /allprojects\s*\{/.exec(text);
  if (!outer) return undefined;
  const block = /repositories\s*\{/g;
  block.lastIndex = outer.index;
  const repos = block.exec(text);
  if (!repos) return undefined;
  const close = closing(text, repos.index + repos[0].length - 1);
  if (close < 0) return undefined;
  return insertLine(text, close, kts ? 'maven("https://jitpack.io")' : "maven { url = 'https://jitpack.io' }");
}

/** The dependency added at the end of the top-level dependencies block (one made when there is none); as it was when it has it. */
export function addGradleDependency(text: string, notation: string): string {
  const what = /libs\.[\w.]+/.exec(notation)?.[0] ?? ARTIFACT;
  if (text.includes(ARTIFACT) || text.includes(what)) return text;
  const deps = /^dependencies\s*\{/m.exec(text);
  const close = deps ? closing(text, deps.index + deps[0].length - 1) : -1;
  if (close < 0) return `${text.replace(/\n*$/, "\n")}\ndependencies {\n    ${notation}\n}\n`;
  return insertLine(text, close, notation);
}

/** The catalog's alias for direct-push, when it has one. */
export function catalogAlias(toml: string): string | undefined {
  return /^\s*([\w-]+)\s*=.*com\.github\.guillecura/m.exec(toml)?.[1] ?? (/^\s*([\w-]+)\s*=.*["']guillecura:?direct-push/m.exec(toml)?.[1]);
}

/** `direct-push` added to the version catalog: its version under [versions], the library under [libraries]. */
export function addToCatalog(toml: string, tag: string): string {
  if (catalogAlias(toml)) return toml;
  let text = toml;
  const hasVersions = /^\[versions\]\s*$/m.test(text);
  if (hasVersions) text = appendToSection(text, "versions", `direct-push = "${tag}"`);
  const library = hasVersions
    ? `direct-push = { group = "com.github.guillecura", name = "direct-push", version.ref = "direct-push" }`
    : `direct-push = { module = "${ARTIFACT}", version = "${tag}" }`;
  if (/^\[libraries\]\s*$/m.test(text)) return appendToSection(text, "libraries", library);
  return `${text.replace(/\n*$/, "\n")}\n[libraries]\n${library}\n`;
}

/** A line after the last one of a TOML section (before the blank lines that end it). */
function appendToSection(text: string, section: string, line: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === `[${section}]`);
  let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  if (end < 0) end = lines.length;
  let last = end - 1;
  while (last > start && lines[last]!.trim() === "") last -= 1;
  lines.splice(last + 1, 0, line);
  return lines.join("\n");
}

/** The index of the brace that closes the one at `open`; -1 when it never does. Strings and comments aren't told apart: Gradle files rarely need it. */
function closing(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/**
 * A line inserted before the brace or bracket at `close`, indented as the block's last line, or one step in from the
 * brace. A block closed on its own line (`{ google() }`) gets the line before the brace, after a `; `.
 */
function insertLine(text: string, close: number, line: string, comma = false): string {
  const lineStart = text.lastIndexOf("\n", close - 1) + 1;
  const before = text.slice(lineStart, close);
  if (before.trim() !== "") return `${text.slice(0, close).trimEnd()}${comma ? ", " : "; "}${line} ${text.slice(close)}`;
  const braceIndent = before;
  const prev = text.slice(0, lineStart).replace(/\n\s*$/, "");
  const prevLine = prev.slice(prev.lastIndexOf("\n") + 1);
  const indent = /[{[(]\s*$/.test(prevLine) ? `${braceIndent}    ` : (/^\s*/.exec(prevLine)?.[0] ?? `${braceIndent}    `);
  const head = comma && !/[,[(]\s*$/.test(prev) ? `${prev},` : prev;
  return `${head}\n${indent}${line}${comma ? "," : ""}\n${text.slice(lineStart)}`;
}

// Apple: the package in Package.swift; an Xcode project's steps.

function apple(app: App, o: AppSetup, r: AppResult) {
  if (app.via === "Package.swift") {
    let added = true;
    update(o, r, join(app.dir, "Package.swift"), (text) => {
      if (text === undefined) return undefined;
      const next = addSwiftPackage(text, o.version);
      added = next !== undefined;
      return next;
    });
    if (!added) r.steps.push(`Add to Package.swift's dependencies: ${swiftPackage(o.version)}`);
    r.steps.push(`And to the app target's dependencies: .product(name: "DirectPush", package: "direct-push")`);
  } else {
    r.steps.push(`Xcode › File › Add Package Dependencies… › ${REPO}`, "The target's Signing & Capabilities › + Capability › Push Notifications");
  }
  r.steps.push(
    "In the app delegate, didFinishLaunching and the token:",
    "  DirectPush.shared.start()",
    "  DirectPush.shared.didRegister(deviceToken: token)",
    "Signed in:",
    `  DirectPush.shared.register(to: URL(string: "${devicesUrl(o)}")!) {`,
    `      ["Authorization": "Bearer \\(try await session.accessToken())"]`,
    "  }",
    "  await DirectPush.shared.requestAuthorization()",
  );
}

/** The leading whitespace of the line `at` is on. */
const lineIndent = (text: string, at: number) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", at - 1) + 1))![0];

const swiftPackage = (version: string) => `.package(url: "${REPO}", from: "${version}")`;

/**
 * The package added to Package(…)'s own `dependencies:` (not a target's), made before `targets:` when there is none;
 * as it was when it has it; undefined when Package( can't be found.
 */
export function addSwiftPackage(text: string, version: string): string | undefined {
  if (text.includes("guillecura/direct-push")) return text;
  const start = /\bPackage\s*\(/.exec(text);
  if (!start) return undefined;
  // The arguments at Package('s own depth: a target's dependencies are deeper.
  let depth = 0;
  let deps = -1;
  let targets = -1;
  for (let i = start.index + start[0].length - 1; i < text.length; i += 1) {
    const c = text[i]!;
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      if (--depth === 0) break;
    } else if (depth === 1 && deps < 0 && text.startsWith("dependencies:", i) && !/\w/.test(text[i - 1]!)) deps = i;
    else if (depth === 1 && targets < 0 && text.startsWith("targets:", i) && !/\w/.test(text[i - 1]!)) targets = i;
  }
  const line = swiftPackage(version);
  if (deps >= 0) {
    const open = text.indexOf("[", deps);
    let d = 0;
    let close = -1;
    for (let i = open; i < text.length; i += 1) {
      if (text[i] === "[" || text[i] === "(") d += 1;
      else if ((text[i] === "]" || text[i] === ")") && --d === 0) {
        close = i;
        break;
      }
    }
    if (close < 0) return undefined;
    if (text.slice(open + 1, close).trim() === "") {
      const indent = lineIndent(text, deps);
      return `${text.slice(0, open)}[\n${indent}    ${line},\n${indent}]${text.slice(close + 1)}`;
    }
    return insertLine(text, close, line, true);
  }
  if (targets < 0) return undefined;
  const indent = lineIndent(text, targets);
  return `${text.slice(0, targets)}dependencies: [\n${indent}    ${line},\n${indent}],\n${indent}${text.slice(targets)}`;
}

// The command.

export interface AppIO extends Pick<InitIO, "ask" | "say"> {
  /** The apps to add the client to, on a checklist; without it, a yes or no for each. */
  apps?(found: App[]): Promise<App[]>;
  /** Before the questions about the apps chosen: where a wizard clears its screen and heads it. */
  chosen?(apps: App[]): void;
  /** Before each app's changes and steps. */
  section?(app: App): void;
}

export interface AppOptions {
  cwd: string;
  /** `--url`: the server's base URL; asked when not given. */
  url?: string;
  /** `--vapid-public-key`; otherwise the env file's, or asked (only with a web app chosen). */
  vapidPublicKey?: string;
  /** Where to look for the VAPID public key: `.env` unless told. */
  envFile?: string;
  swSource?: string;
}

export async function app(io: AppIO, o: AppOptions): Promise<number> {
  const found = findApps(o.cwd);
  if (!found.length) {
    io.say("No app found here: a web project (package.json with a front-end framework, or an index.html), Android (settings.gradle) or iOS and macOS (an .xcodeproj, Package.swift), up to three folders down.", "note");
    io.say("Run it in the app's folder; README › Connect an app has the rest.");
    return 1;
  }
  let apps: App[];
  if (io.apps) apps = await io.apps(found);
  else {
    apps = [];
    io.say("");
    for (const a of found) if (await yes(io, `Add direct-push to ${KIND_LABEL[a.kind]} in ${a.dir === "." ? "./" : a.dir} (${a.via})?`, true)) apps.push(a);
  }
  if (!apps.length) {
    io.say("No app chosen: nothing changed.");
    return 0;
  }
  io.chosen?.(apps);

  const serverUrl = o.url ?? (await optional(io, `Your server's URL, e.g. ${PLACEHOLDER_URL} (optional)`, (v) =>
    /^https?:\/\/[^\s/]+/.test(v) ? undefined : "an http(s) address, like https://api.example.com/push"));
  let vapidPublicKey = o.vapidPublicKey;
  if (!vapidPublicKey && apps.some((a) => a.kind === "web")) {
    const file = o.envFile ?? ".env";
    vapidPublicKey = readEnvFile(join(o.cwd, file)).VAPID_PUBLIC_KEY;
    if (vapidPublicKey) io.say(`  The VAPID public key from ${file}.`, "ok");
    else {
      vapidPublicKey = await optional(io, "The VAPID public key, as init printed it (optional)", (v) =>
        /^[A-Za-z0-9_-]{86,88}$/.test(v) ? undefined : "base64url, 87 characters, as init printed it");
    }
  }

  for (const a of apps) {
    io.section?.(a);
    io.say("");
    io.say(`${KIND_LABEL[a.kind]} · ${a.dir === "." ? "./" : a.dir}`);
    const r = addToApp(a, { root: o.cwd, version: VERSION, serverUrl, vapidPublicKey, swSource: o.swSource });
    for (const path of r.changed) io.say(`  ✓ ${path}`, "ok");
    for (const path of r.unchanged) io.say(`  ✓ ${path} (already there)`, "dim");
    // Steps numbered, the code under each indented and set apart: what to do reads down the left edge.
    let n = 0;
    for (const step of r.steps) {
      if (!step) continue;
      if (step.startsWith("  ")) io.say(`     ${step.slice(2)}`, "code");
      else io.say(`  ${++n}. ${step}`);
    }
  }
  await offerSkill(io, { cwd: o.cwd });
  return 0;
}

/** Asked until it is empty or right; empty is undefined. */
async function optional(io: AppIO, question: string, wrong: (v: string) => string | undefined): Promise<string | undefined> {
  for (;;) {
    const v = (await io.ask(`  ${question}: `)).trim().replace(/\/+$/, "");
    if (!v) return undefined;
    const why = wrong(v);
    if (!why) return v;
    io.say(`  ${why}.`, "bad");
  }
}
