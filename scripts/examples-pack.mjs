#!/usr/bin/env node
/**
 * Pack @bladeai/agent-core and @bladeai/agent-kit into
 * examples/react-sdk-example/vendor/ for tarball-based integration testing.
 */
import { execSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const vendorDir = join(root, "examples", "react-sdk-example", "vendor")
const webDir = join(root, "web")

const packages = [
  { name: "@bladeai/agent-core", dir: join(webDir, "packages", "core") },
  { name: "@bladeai/agent-kit", dir: join(webDir, "packages", "agent-kit") },
]

function packPackage(pkgDir, { patchKitCoreDep = false } = {}) {
  const pkgJsonPath = join(pkgDir, "package.json")
  let restored = null
  if (patchKitCoreDep) {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"))
    restored = pkg.dependencies?.["@bladeai/agent-core"]
    pkg.dependencies["@bladeai/agent-core"] = "0.1.0"
    writeFileSync(pkgJsonPath, `${JSON.stringify(pkg, null, 2)}\n`)
  }
  try {
    execSync("pnpm pack --pack-destination " + JSON.stringify(vendorDir), {
      cwd: pkgDir,
      stdio: "inherit",
      env: { ...process.env },
    })
  } finally {
    if (patchKitCoreDep && restored !== null) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8"))
      pkg.dependencies["@bladeai/agent-core"] = restored
      writeFileSync(pkgJsonPath, `${JSON.stringify(pkg, null, 2)}\n`)
    }
  }
}

mkdirSync(vendorDir, { recursive: true })

for (const old of readdirSync(vendorDir).filter((f) => f.endsWith(".tgz"))) {
  rmSync(join(vendorDir, old))
}

for (const pkg of packages) {
  if (!existsSync(pkg.dir)) {
    console.error(`Missing package dir: ${pkg.dir}`)
    process.exit(1)
  }
  console.log(`\n=== Packing ${pkg.name} ===`)
  packPackage(pkg.dir, { patchKitCoreDep: pkg.name === "@bladeai/agent-kit" })
}

const tgzFiles = readdirSync(vendorDir).filter((f) => f.endsWith(".tgz")).sort()
console.log("\nPacked:")
for (const f of tgzFiles) {
  console.log(`  vendor/${f}`)
}
console.log("\nUpdate examples/react-sdk-example/package.json file: deps if versions changed.")
