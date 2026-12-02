import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addGradleDependency, addJitpack, addSwiftPackage, addToApp, addToCatalog, findApps, serviceWorker } from "../src/apps.ts";
import { deliver, gist, hostHere, type InitIO, type System } from "../src/init.ts";

function temp(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "direct-push-apps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (path: string, text = "") => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  return { dir, put };
}

test("findApps: web, Android and Apple projects up to three folders down, past what isn't an app", (t) => {
  const { dir, put } = temp(t);
  put("package.json", JSON.stringify({ dependencies: { next: "16", react: "19" } }));
  put("android/settings.gradle", "");
  put("ios/App/App.xcodeproj/project.pbxproj");
  put("packages/site/index.html");
  put("packages/kit/Package.swift", 'let package = Package(name: "Kit", targets: [])');
  put("packages/rn/package.json", JSON.stringify({ dependencies: { react: "19", "react-native": "0.80" } })); // no web page
  put("packages/api/package.json", JSON.stringify({ dependencies: { hono: "4" } }));                       // no front end
  put("node_modules/vue/package.json", JSON.stringify({ dependencies: { vue: "3" } }));
  put(".git/x/index.html");
  put("a/b/c/d/index.html");                                                                                // four down
  assert.deepEqual(
    findApps(dir).map((a) => `${a.kind} ${a.dir} ${a.via}`).sort(),
    ["android android settings.gradle", "apple ios/App App.xcodeproj", "apple packages/kit Package.swift", "web . package.json (next)", "web packages/site index.html"],
  );
});

test("Gradle: JitPack and the dependency added once, the file's own layout kept", () => {
  const settings = 'dependencyResolutionManagement {\n  repositories {\n    google()\n    mavenCentral()\n  }\n}\ninclude(":app")\n';
  const once = addJitpack(settings, true)!;
  assert.equal(once, 'dependencyResolutionManagement {\n  repositories {\n    google()\n    mavenCentral()\n    maven("https://jitpack.io")\n  }\n}\ninclude(":app")\n');
  assert.equal(addJitpack(once, true), once);
  assert.match(addJitpack("allprojects {\n    repositories {\n        google()\n    }\n}\n", false)!, /        maven \{ url = 'https:\/\/jitpack\.io' \}\n    \}/);
  assert.equal(addJitpack("rootProject.name = 'x'\n", false), undefined, "nowhere to add it: left alone, said as a step");

  const build = "android {\n    buildscript { dependencies { } }\n}\n\ndependencies {\n    implementation(libs.androidx.core)\n}\n";
  const dep = addGradleDependency(build, "implementation(libs.direct.push)");
  assert.equal(dep, "android {\n    buildscript { dependencies { } }\n}\n\ndependencies {\n    implementation(libs.androidx.core)\n    implementation(libs.direct.push)\n}\n");
  assert.equal(addGradleDependency(dep, "implementation(libs.direct.push)"), dep);
  const groovy = addGradleDependency("plugins { id 'com.android.application' }\n", "implementation 'com.github.guillecura:direct-push:v1.0.1'");
  assert.match(groovy, /\ndependencies \{\n    implementation 'com\.github\.guillecura:direct-push:v1\.0\.1'\n\}\n$/);
  assert.equal(addGradleDependency(groovy, "implementation 'com.github.guillecura:direct-push:v1.0.1'"), groovy);

  const toml = '[versions]\nagp = "8.5.0"\n\n[libraries]\njunit = { group = "junit", name = "junit", version = "4.13" }\n\n[plugins]\n';
  const catalog = addToCatalog(toml, "v1.0.1");
  assert.equal(
    catalog,
    '[versions]\nagp = "8.5.0"\ndirect-push = "v1.0.1"\n\n[libraries]\njunit = { group = "junit", name = "junit", version = "4.13" }\n' +
      'direct-push = { group = "com.github.guillecura", name = "direct-push", version.ref = "direct-push" }\n\n[plugins]\n',
  );
  assert.equal(addToCatalog(catalog, "v1.0.1"), catalog);
});

test("Package.swift: the package added to Package's own dependencies once, not a target's", () => {
  const pkg = [
    "let package = Package(",
    '    name: "Acme",',
    "    dependencies: [",
    '        .package(url: "https://github.com/a/b", from: "1.0.0")',
    "    ],",
    "    targets: [",
    '        .target(name: "Acme", dependencies: [.product(name: "B", package: "b")]),',
    "    ]",
    ")",
    "",
  ].join("\n");
  const once = addSwiftPackage(pkg, "1.0.1")!;
  assert.match(once, /from: "1\.0\.0"\),\n {8}\.package\(url: "https:\/\/github\.com\/guillecura\/direct-push", from: "1\.0\.1"\),\n {4}\],\n {4}targets/);
  assert.equal(addSwiftPackage(once, "1.0.1"), once);
  const none = addSwiftPackage('let package = Package(\n    name: "Acme",\n    targets: [\n        .target(name: "Acme", dependencies: []),\n    ]\n)\n', "1.0.1")!;
  assert.match(none, /\n {4}dependencies: \[\n {8}\.package\(url: "https:\/\/github\.com\/guillecura\/direct-push", from: "1\.0\.1"\),\n {4}\],\n {4}targets: \[\n {8}\.target\(name: "Acme", dependencies: \[\]\)/);
  assert.equal(addSwiftPackage(none, "1.0.1"), none);
  assert.equal(addSwiftPackage("// no package here\n", "1.0.1"), undefined);
});

test("addToApp: the edits through the files, twice; a service worker of the site's own is left alone", (t) => {
  const { dir, put } = temp(t);
  put("android/settings.gradle.kts", 'dependencyResolutionManagement {\n    repositories {\n        google()\n    }\n}\ninclude(":app")\n');
  put("android/gradle/libs.versions.toml", '[versions]\nagp = "8.5.0"\n\n[libraries]\n');
  put("android/app/build.gradle.kts", "plugins {\n    alias(libs.plugins.android.application)\n}\n\ndependencies {\n}\n");
  put("ios/Package.swift", 'let package = Package(\n    name: "Acme",\n    targets: []\n)\n');
  put("site/public/sw.js", "self.addEventListener('fetch', () => {});\n");
  put("site/package.json", JSON.stringify({ dependencies: { vue: "3" } }));
  const o = { root: dir, version: "1.0.1", swSource: "export function onPush() {}\nexport function onNotificationClick() {}\n" };
  const apps = findApps(dir);
  const first = apps.map((a) => addToApp(a, o));
  assert.deepEqual(first.flatMap((r) => r.changed).sort(), ["android/app/build.gradle.kts", "android/gradle/libs.versions.toml", "android/settings.gradle.kts", "ios/Package.swift"]);
  assert.match(readFileSync(join(dir, "android/app/build.gradle.kts"), "utf8"), /dependencies \{\n    implementation\(libs\.direct\.push\)\n\}/);
  const web = first[apps.findIndex((a) => a.kind === "web")]!;
  assert.match(web.steps.join("\n"), /site\/public\/sw\.js is the site's own worker/);
  assert.match(web.steps.join("\n"), /https:\/\/api\.example\.com\/push\/devices/, "no URL given: the placeholder");

  const second = apps.map((a) => addToApp(a, o));
  assert.deepEqual(second.flatMap((r) => r.changed), [], "run again, nothing changes");
  assert.equal(second.flatMap((r) => r.unchanged).length, 5);
});

test("the service worker written is a classic one: no export left, the listeners after", () => {
  const sw = serviceWorker(readFileSync(new URL("../dist/sw.js", import.meta.url), "utf8"), "1.0.1");
  assert.doesNotMatch(sw, /^\s*(export|import)\b/m);
  assert.match(sw, /^function onPush\(/m);
  assert.match(sw, /self\.addEventListener\("push", \(event\) => onPush\(event\)\);\nself\.addEventListener\("notificationclick"/);
  new Function(sw); // parses as a script
});

/** An io that answers from a list and keeps what it said. */
function io(answers: string[]) {
  const said: string[] = [];
  const asked: string[] = [];
  const it: InitIO = {
    ask: async (q) => {
      asked.push(q);
      return answers.shift() ?? "";
    },
    say: (line) => said.push(line),
  };
  return { it, said, asked };
}

test("deliver: the secrets command shown, asked, run; its output never shown, a failure's line with the values blanked", async (t) => {
  const { dir, put } = temp(t);
  const secret = "c2VjcmV0LXZhbHVlLXRoYXQtbXVzdC1ub3Qtc2hvdw";
  put(".env", `FCM_SERVICE_ACCOUNT=${secret}\nCRON_SECRET=hunter2-hunter2\n`);
  put("supabase/config.toml");
  const envFile = join(dir, ".env");
  const runs: string[][] = [];
  const echoing = (code: number): System => ({
    has: () => true,
    run: async (command, args) => {
      runs.push([command, ...args]);
      return { code, output: `Setting FCM_SERVICE_ACCOUNT=${secret}\nCRON_SECRET=hunter2-hunter2\nError: unexpected status 401 for ${secret}\n` };
    },
  });

  const ok = io(["y"]);
  await deliver(ok.it, "supabase", { envFile, cwd: dir, system: echoing(0) });
  assert.deepEqual(runs, [["supabase", "secrets", "set", "--env-file", envFile]]);
  assert.match(ok.said.join("\n"), new RegExp(`Supabase: supabase secrets set --env-file ${envFile}`));
  assert.match(ok.said.join("\n"), /Done: Supabase has the secrets/);

  const bad = io([""]);
  await deliver(bad.it, "supabase", { envFile, cwd: dir, system: echoing(1) });
  const text = bad.said.join("\n");
  assert.match(text, /It failed \(exit 1\): Error: unexpected status 401 for …/);
  for (const out of [ok.said.join("\n"), text]) {
    assert.ok(!out.includes(secret) && !out.includes("hunter2"), "no value, ever");
  }

  const no = io(["n"]);
  runs.length = 0;
  await deliver(no.it, "supabase", { envFile, cwd: dir, system: echoing(0) });
  assert.deepEqual(runs, [], "no: not run");

  // Workers with no wrangler file, Supabase with no CLI: the command printed, nothing asked or run.
  for (const [host, system] of [["workers", echoing(0)], ["supabase", { ...echoing(0), has: () => false }]] as const) {
    const off = io([]);
    rmSync(join(dir, "supabase"), { recursive: true, force: true });
    await deliver(off.it, host, { envFile, cwd: dir, system });
    assert.deepEqual([off.asked, runs], [[], []]);
    assert.match(off.said.join("\n"), /Not run: /);
  }
  assert.match(gist("\x1b[31mfailed\x1b[0m: token AAAABBBBCCCCDDDDEEEEFFFFGGGGHHHHIIII", []), /^failed: token …$/);
});

test("hostHere: a supabase/ or a wrangler file says where; the own-server and later ways say how", async (t) => {
  const { dir, put } = temp(t);
  assert.equal(hostHere(dir), undefined);
  put("wrangler.jsonc", "{}");
  assert.equal(hostHere(dir), "workers");
  put("supabase/config.toml");
  assert.equal(hostHere(dir), "supabase");
  const own = io([]);
  await deliver(own.it, "server", { envFile: ".env", cwd: dir, system: { has: () => true, run: async () => ({ code: 0, output: "" }) } });
  assert.match(own.said.join("\n"), /node --env-file=\.env server\.js[\s\S]*Keep it out of git/);
  const later = io([]);
  await deliver(later.it, "later", { envFile: ".env", cwd: dir, system: { has: () => true, run: async () => ({ code: 0, output: "" }) } });
  assert.match(later.said.join("\n"), /supabase secrets set --env-file \.env[\s\S]*npx wrangler secret bulk \.env/);
});
