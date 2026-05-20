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
const coreDir = join(repoRoot, "web", "packages", "core")
const publishDir = join(kitDir, "publish")
const distDir = join(publishDir, "dist")

rmSync(publishDir, { recursive: true, force: true })
mkdirSync(join(distDir, "internal"), { recursive: true })

cpSync(join(coreDir, "dist"), join(distDir, "internal", "core"), { recursive: true })

for (const name of ["client", "react"]) {
  for (const ext of [".js", ".js.map", ".d.ts", ".d.ts.map"]) {
    cpSync(join(kitDir, "dist", `${name}${ext}`), join(distDir, `${name}${ext}`))
  }
}

writeFileSync(
  join(distDir, "index.js"),
  'export * from "./client.js";\n//# sourceMappingURL=index.js.map\n',
)
writeFileSync(
  join(distDir, "index.js.map"),
  JSON.stringify({ version: 3, file: "index.js", sources: [], sourcesContent: [], names: [], mappings: "" }),
)
writeFileSync(
  join(distDir, "index.d.ts"),
  'export * from "./client.js";\n',
)
writeFileSync(
  join(distDir, "index.d.ts.map"),
  JSON.stringify({ version: 3, file: "index.d.ts", sources: [], sourcesContent: [], names: [], mappings: "" }),
)

function rewriteFile(path, replacements) {
  let content = readFileSync(path, "utf8")
  for (const [from, to] of replacements) {
    content = content.split(from).join(to)
  }
  writeFileSync(path, content)
}

rewriteFile(join(distDir, "react.js"), [
  ['from "@bladeai/agent-core"', 'from "./internal/core/index.js"'],
])
rewriteFile(join(distDir, "react.d.ts"), [
  ['from "@bladeai/agent-core"', 'from "./internal/core/index.js"'],
])

const corePackage = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8"))
const kitPackage = JSON.parse(readFileSync(join(kitDir, "package.json"), "utf8"))

const packageJson = {
  name: "@blade-hq/agent-kit",
  version,
  type: "module",
  main: "dist/index.js",
  types: "dist/index.d.ts",
  exports: {
    ".": {
      types: "./dist/index.d.ts",
      default: "./dist/index.js",
    },
    "./client": {
      types: "./dist/client.d.ts",
      default: "./dist/client.js",
    },
    "./react": {
      types: "./dist/react.d.ts",
      default: "./dist/react.js",
    },
  },
  files: ["dist", "!dist/**/*.test.*"],
  sideEffects: false,
  publishConfig: {
    access: "public",
  },
  dependencies: {
    ...corePackage.dependencies,
    ...kitPackage.dependencies,
  },
  peerDependencies: {
    ...corePackage.peerDependencies,
    ...kitPackage.peerDependencies,
  },
  peerDependenciesMeta: Object.fromEntries(
    Object.keys({
      ...corePackage.peerDependencies,
      ...kitPackage.peerDependencies,
    }).map((name) => [name, { optional: true }]),
  ),
}

delete packageJson.dependencies["@bladeai/agent-core"]
delete packageJson.peerDependencies?.["@bladeai/agent-core"]
delete packageJson.peerDependenciesMeta?.["@bladeai/agent-core"]

writeFileSync(join(publishDir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`)
