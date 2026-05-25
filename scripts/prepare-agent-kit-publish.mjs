#!/usr/bin/env node
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const version = process.env.PACKAGE_VERSION

if (!version) {
  console.error("PACKAGE_VERSION is required")
  process.exit(1)
}

const kitDir = join(repoRoot, "web", "packages", "agent-kit")
const publishDir = join(kitDir, "publish")
const kitPackage = JSON.parse(readFileSync(join(kitDir, "package.json"), "utf8"))

rmSync(publishDir, { recursive: true, force: true })
mkdirSync(publishDir, { recursive: true })
cpSync(join(kitDir, "dist"), join(publishDir, "dist"), { recursive: true })
cpSync(join(kitDir, "README.md"), join(publishDir, "README.md"))

const packageJson = {
  name: kitPackage.name,
  version,
  type: kitPackage.type,
  main: "./dist/react/index.js",
  types: "./dist/react/index.d.ts",
  exports: kitPackage.publishConfig.exports,
  files: ["dist", "README.md"],
  sideEffects: ["**/*.css"],
  publishConfig: {
    access: "public",
  },
  dependencies: kitPackage.dependencies,
  peerDependencies: kitPackage.peerDependencies,
  peerDependenciesMeta: kitPackage.peerDependenciesMeta,
}

writeFileSync(join(publishDir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`)
