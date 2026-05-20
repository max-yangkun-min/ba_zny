#!/usr/bin/env node
/**
 * Pack the public @blade-hq/agent-kit package into
 * examples/react-sdk-example/vendor/ for tarball-based integration testing.
 */
import { execSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const vendorDir = join(root, "examples", "react-sdk-example", "vendor")
const webDir = join(root, "web")
const kitDir = join(webDir, "packages", "agent-kit")
const publishDir = join(kitDir, "publish")
const kitVersion = JSON.parse(readFileSync(join(kitDir, "package.json"), "utf8")).version

if (!existsSync(kitDir)) {
  console.error(`Missing package dir: ${kitDir}`)
  process.exit(1)
}

mkdirSync(vendorDir, { recursive: true })

for (const old of readdirSync(vendorDir).filter((f) => f.endsWith(".tgz"))) {
  rmSync(join(vendorDir, old))
}

console.log("\n=== Building AgentKit packages ===")
execSync("pnpm --filter @bladeai/agent-core build", { cwd: webDir, stdio: "inherit" })
execSync("pnpm --filter @blade-hq/agent-kit build", { cwd: webDir, stdio: "inherit" })

console.log("\n=== Preparing public @blade-hq/agent-kit package ===")
execSync("node scripts/prepare-agent-kit-publish.mjs", {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, PACKAGE_VERSION: kitVersion },
})

console.log("\n=== Packing @blade-hq/agent-kit ===")
execSync("pnpm pack --pack-destination " + JSON.stringify(vendorDir), {
  cwd: publishDir,
  stdio: "inherit",
})

rmSync(publishDir, { recursive: true, force: true })

const tgzFiles = readdirSync(vendorDir).filter((f) => f.endsWith(".tgz")).sort()
console.log("\nPacked:")
for (const f of tgzFiles) {
  console.log(`  vendor/${f}`)
}
