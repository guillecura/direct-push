import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// direct-push/web and direct-push/sw as the code that uses them sees them: a page with the DOM library alone, a
// service worker with the WebWorker library alone. The package's own typecheck can't do it (it has the DOM library
// and Node's types, and the WebWorker library can't join them), so each gets its own program here, in
// test/types/<name>/tsconfig.json.

const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

function typecheck(project: string): Promise<{ code: number; output: string }> {
  const config = fileURLToPath(new URL(`./types/${project}/tsconfig.json`, import.meta.url));
  return new Promise((resolve) => {
    execFile(process.execPath, [tsc, "-p", config, "--pretty", "false"], (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code ?? 1) : 0, output: `${stdout}${stderr}` });
    });
  });
}

test("direct-push/sw type-checks in a service worker (WebWorker library, no DOM, no Node), and the real events fit it", async () => {
  const { code, output } = await typecheck("worker");
  assert.equal(code, 0, output);
});

test("direct-push/web type-checks in a page (DOM library, no Node)", async () => {
  const { code, output } = await typecheck("browser");
  assert.equal(code, 0, output);
});
