import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Chrome accepts at most four integers in [0, 65535]. Keep the BA version
// verbatim for display, and reserve ordered ranges for its release channels.
export function extensionVersion(version) {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(beta|rc)\.(0|[1-9]\d*))?$/.exec(version);
  if (!match) throw new Error(`Invalid BA release version: ${version}`);
  const parts = match.slice(1, 4).map(Number);
  const channel = match[4];
  const sequence = Number(match[5] ?? 0);
  if (parts.some((part) => part > 65535)
      || (channel === "beta" && sequence > 32767)
      || (channel === "rc" && sequence > 32766)) {
    throw new Error(`BA release version exceeds Chrome's version range: ${version}`);
  }
  parts.push(channel === "beta" ? sequence : channel === "rc" ? 32768 + sequence : 65535);
  if (parts.every((part) => part === 0)) throw new Error("Chrome version must not be all zero");
  return parts.join(".");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [manifestPath, version] = process.argv.slice(2);
  const numericVersion = extensionVersion(version);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.version = numericVersion;
  manifest.version_name = version;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Browser extension: ${version} (${numericVersion})`);
}
