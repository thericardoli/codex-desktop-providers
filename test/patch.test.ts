import assert from "node:assert/strict";
import test from "node:test";
import { createPackage } from "@electron/asar";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyPatch, planPatch } from "../src/patch/patch.js";
import { MANIFEST_PATH, RUNTIME_DIRECTORY } from "../src/patch/constants.js";
import { readText, rewriteArchive, sha256 } from "../src/patch/archive.js";
import {
  shared,
  sharedWithExtension,
  extensionMethod,
  picker,
  nestedPicker,
  hosted,
} from "./fixtures.js";

const runtime = fileURLToPath(new URL("../src/runtime", import.meta.url));
const sharedPath = "webview/assets/renamed-client-abc123.js";
const pickerPath = "webview/assets/nested/menu-new.mjs";
const standard = { [sharedPath]: shared, [pickerPath]: picker };
const hostPath = ".vite/build/renamed-host-abc.cjs";

async function fixture(
  files: Record<string, string>,
  run: (archive: string) => Promise<void>,
  version?: string,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "desktop-providers-plan-"));
  try {
    const source = join(root, "source");
    await mkdir(source);
    await writeFile(
      join(source, "package.json"),
      JSON.stringify(version ? { version } : {}),
    );
    for (const [path, content] of Object.entries(files)) {
      await mkdir(dirname(join(source, path)), { recursive: true });
      await writeFile(join(source, path), content);
    }
    const archive = join(root, "app.asar");
    await createPackage(source, archive);
    await run(archive);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const version of ["99.123.456-future", "0.0.1-old", undefined]) {
  test(`discover renamed assets without a version allowlist (${version ?? "absent version"})`, async () => {
    await fixture(
      standard,
      async (archive) => {
        const before = sha256(await readFile(archive));
        const plan = await planPatch(archive, runtime);
        assert.equal(plan.status, "ready");
        assert.equal(plan.manifest.appVersion, version ?? "unknown");
        assert.equal(
          sha256(await readFile(archive)),
          before,
          "Planning must not write",
        );
        assert.match(
          plan.changes.get(pickerPath)!.toString(),
          /from "\.\.\/codex-desktop-providers\/index.js"/,
        );
        await applyPatch(archive, plan);
        const patched = sha256(await readFile(archive));
        const again = await planPatch(archive, runtime);
        assert.equal(again.status, "already-patched");
        assert.equal(again.changes.size, 0);
        await applyPatch(archive, again);
        assert.equal(sha256(await readFile(archive)), patched);
        assert.deepEqual(
          JSON.parse(readText(archive, MANIFEST_PATH)),
          plan.manifest,
        );
      },
      version,
    );
  });
}

test("discover optional hosted manager and request boundaries across main-process assets", async () => {
  await fixture({ ...standard, [hostPath]: hosted }, async (archive) => {
    const plan = await planPatch(archive, runtime);
    assert.ok(plan.changes.has(hostPath));
    assert.match(
      plan.changes.get(hostPath)!.toString(),
      /const __codexDesktopProviders=\(\)=>import\("\.\.\/\.\.\/webview\/assets\/codex-desktop-providers\/index.js"\)/,
    );
    assert.equal(
      plan.changes.get(`${RUNTIME_DIRECTORY}/package.json`)!.toString(),
      '{"type":"module"}\n',
    );
    await applyPatch(archive, plan);
    assert.equal((await planPatch(archive, runtime)).status, "already-patched");
  });
});

test("accept changed source hashes and both roles combined in one differently named asset", async () => {
  await fixture(
    {
      "webview/assets/combined.js": `// Different upstream build\n${shared}\n${picker}`,
    },
    async (archive) => {
      const plan = await planPatch(archive, runtime);
      assert.equal(Object.keys(plan.manifest.inputs).length, 1);
      assert.equal(
        (
          plan.changes
            .get("webview/assets/combined.js")!
            .toString()
            .match(/import \* as __codexDesktopProviders/g) ?? []
        ).length,
        1,
      );
      await applyPatch(archive, plan);
      assert.equal(
        (await planPatch(archive, runtime)).status,
        "already-patched",
      );
    },
    "26.1007.71326",
  );
});

test("discover patch points split across three modules", async () => {
  const boundary = shared.indexOf("export class Manager");
  await fixture(
    {
      "webview/client.mjs": shared.slice(0, boundary),
      "webview/chunks/defaults.js": shared.slice(boundary),
      [pickerPath]: picker,
    },
    async (archive) => {
      const plan = await planPatch(archive, runtime);
      assert.equal(Object.keys(plan.manifest.inputs).length, 3);
      assert.match(
        plan.changes.get("webview/client.mjs")!.toString(),
        /from "\.\/assets\/codex-desktop-providers\/index.js"/,
      );
      await applyPatch(archive, plan);
      assert.equal(
        (await planPatch(archive, runtime)).status,
        "already-patched",
      );
    },
    "future",
  );
});

test("patch and verify an anonymous filter nested inside the effort selector", async () => {
  await fixture(
    { [sharedPath]: shared, [pickerPath]: nestedPicker },
    async (archive) => {
      const before = sha256(await readFile(archive));
      const plan = await planPatch(archive, runtime);
      assert.equal(plan.status, "ready");
      assert.equal(sha256(await readFile(archive)), before);
      const patched = plan.changes.get(pickerPath)!.toString();
      assert.match(patched, /restorePickerEfforts/);
      assert.match(patched, /isRegisteredModel\(selected\)/);
      await applyPatch(archive, plan);
      assert.equal(
        (await planPatch(archive, runtime)).status,
        "already-patched",
      );
    },
  );
});

test("include extension dispatch in the unique logical request patch point", async () => {
  await fixture(
    { [sharedPath]: sharedWithExtension, [pickerPath]: picker },
    async (archive) => {
      const plan = await planPatch(archive, runtime);
      assert.match(
        plan.changes.get(sharedPath)!.toString(),
        /intercept\(this,method,\{ \.\.\.request, \.\.\.extensions \}/,
      );
      await applyPatch(archive, plan);
      assert.equal(
        (await planPatch(archive, runtime)).status,
        "already-patched",
      );
    },
  );
});

const nestedDefaults = shared
  .slice(0, shared.indexOf("export class Manager"))
  .replace(
    "return this.enqueueRequest(method, params, options);",
    "class Nested { setDefaultModelConfig(model, effort) { return this.defaultTurnConfig.writeModel(model, effort); } } return this.enqueueRequest(method, params, options);",
  );

test("discover hosted boundaries outside a particular bundler directory", async () => {
  await fixture(
    { ...standard, "host/nested/runtime.cjs": hosted },
    async (archive) => {
      const plan = await planPatch(archive, runtime);
      assert.ok(plan.changes.has("host/nested/runtime.cjs"));
    },
  );
});

const hostedClient = hosted.slice(0, hosted.indexOf("class HostedManager"));
const secondHostPath = ".vite/build/another.cjs";

test("patch the same hosted dispatcher in both bundles", async () => {
  await fixture(
    { ...standard, [hostPath]: hosted, [secondHostPath]: hostedClient },
    async (archive) => {
      const plan = await planPatch(archive, runtime);
      for (const path of [hostPath, secondHostPath]) {
        const output = plan.changes.get(path)?.toString() ?? "";
        assert.match(output, /runtime\.intercept\(/);
        assert.match(output, /runtime\.prewarm\(/);
      }
    },
  );
});

for (const [name, files, error] of [
  [
    "overlapping patch points",
    { [sharedPath]: nestedDefaults, [pickerPath]: picker },
    /Overlapping upstream patch points/,
  ],
  ["missing patch points", { [sharedPath]: shared }, /visibility.*found 0/],
  [
    "missing host request point",
    {
      ...standard,
      [hostPath]: hosted.slice(hosted.indexOf("class HostedManager")),
    },
    /host-request.*found 0/,
  ],
  [
    "ambiguous host request points",
    {
      ...standard,
      [hostPath]: hosted,
      [secondHostPath]: hostedClient.replace(
        'method !== "turn/addUserMessage"',
        'method !== "thread/start"',
      ),
    },
    /host-request.*found 2/,
  ],
  [
    "ambiguous host default writers",
    { ...standard, [hostPath]: hosted, [secondHostPath]: hosted },
    /host-defaults.*found 2/,
  ],
  [
    "missing extension dispatch boundary",
    {
      ...standard,
      [sharedPath]: sharedWithExtension.replaceAll(
        "this.enqueueRequest(method,",
        "this.unknown(method,",
      ),
    },
    /Missing extension enqueueRequest/,
  ],
  [
    "ambiguous extension dispatchers",
    {
      ...standard,
      [sharedPath]: sharedWithExtension.replace(
        extensionMethod,
        extensionMethod + extensionMethod,
      ),
    },
    /Ambiguous extension request/,
  ],
  [
    "ambiguous patch points across assets",
    { ...standard, "webview/assets/duplicate.js": shared },
    /request.*found 2/,
  ],
  [
    "malformed candidate",
    {
      ...standard,
      "webview/assets/broken.js":
        "class Client { prewarmThreadStart( // dispatchMessage",
    },
    /Cannot inspect renderer asset/,
  ],
  [
    "runtime without manifest",
    {
      ...standard,
      [`${RUNTIME_DIRECTORY}/index.js`]: "export const occupied = true",
    },
    /Runtime asset already exists/,
  ],
] as const) {
  test(`leave the original archive intact on ${name}`, async () => {
    await fixture(
      files,
      async (archive) => {
        const before = sha256(await readFile(archive));
        await assert.rejects(planPatch(archive, runtime), error);
        assert.equal(sha256(await readFile(archive)), before);
      },
      "any-version",
    );
  });
}

test("verify installed patch integrity without upstream hash expectations", async () => {
  await fixture(standard, async (archive) => {
    await applyPatch(archive, await planPatch(archive, runtime));
    await rewriteArchive(
      archive,
      new Map([[sharedPath, Buffer.from("export const damaged = true;")]]),
    );
    const damaged = sha256(await readFile(archive));
    await assert.rejects(planPatch(archive, runtime), /integrity verification/);
    assert.equal(sha256(await readFile(archive)), damaged);
  });
});

test("reject invalid installed manifests without writing", async () => {
  await fixture(standard, async (archive) => {
    await applyPatch(archive, await planPatch(archive, runtime));
    await rewriteArchive(
      archive,
      new Map([
        [MANIFEST_PATH, Buffer.from('{"schemaVersion":2,"outputs":null}')],
      ]),
    );
    const before = sha256(await readFile(archive));
    await assert.rejects(planPatch(archive, runtime), /invalid patch/);
    assert.equal(sha256(await readFile(archive)), before);
  });
});
