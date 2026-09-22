import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { extensionVersion } from "../../scripts/stamp-browser-extension-version.mjs";

test("Chrome versions distinguish BA releases and preserve channel/patch ordering", () => {
  const releases = ["2610.0.0-beta.88", "2610.0.0-beta.89", "2610.0.0-beta.32767", "2610.0.0-rc.0", "2610.0.0-rc.32766", "2610.0.0", "2610.0.1-beta.0", "2610.1.0-beta.0", "2612.0.0-beta.0"];
  const versions = releases.map(extensionVersion);
  assert.equal(versions[1], "2610.0.0.89");
  const compare = (a, b) => {
    const right = b.split(".").map(Number);
    return a.split(".").map(Number).map((part, i) => part - right[i]).find((delta) => delta !== 0) ?? 0;
  };
  for (let i = 1; i < versions.length; i++) assert.ok(compare(versions[i - 1], versions[i]) < 0);
  assert.equal(extensionVersion("65535.65535.65535"), "65535.65535.65535.65535");
  for (const invalid of [undefined, "", "2610.0", "2610.0.0-alpha.1", "2610.0.0-beta.01", "2610.0.0-beta.32768", "2610.0.0-rc.32767", "65536.0.0", "0.0.0-beta.0"]) {
    assert.throws(() => extensionVersion(invalid));
  }
});

test("release stamping writes the distributed manifest without changing identity or permissions", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "blade-extension-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifestPath = join(dir, "manifest.json");
  const original = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  writeFileSync(manifestPath, JSON.stringify(original));
  const script = fileURLToPath(new URL("../../scripts/stamp-browser-extension-version.mjs", import.meta.url));
  const run = (version) => spawnSync(process.execPath, [script, manifestPath, version], { encoding: "utf8" });
  const result = run("2610.0.0-beta.89");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(manifestPath, "utf8")), { ...original, version: "2610.0.0.89", version_name: "2610.0.0-beta.89" });
  const stamped = readFileSync(manifestPath, "utf8");
  assert.equal(run("2610.0.0-beta.89").status, 0);
  assert.equal(readFileSync(manifestPath, "utf8"), stamped, "re-running the same release is deterministic");
  assert.notEqual(run("2610.0.0-beta.32768").status, 0);
  assert.equal(readFileSync(manifestPath, "utf8"), stamped, "invalid input must not modify the manifest");
});
