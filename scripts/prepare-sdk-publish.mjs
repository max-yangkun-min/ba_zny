#!/usr/bin/env node
// 为 @blade-hq/agent-client 与 @blade-hq/agent-react 生成 npm 发布目录
// （<包>/publish/：dist + README + 重写过版本与 exports 的 package.json）。
// workspace:* 依赖改写为同版本号，保证两包同步发布可安装。
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const version = process.env.PACKAGE_VERSION

if (!version) {
  console.error("PACKAGE_VERSION is required")
  process.exit(1)
}

for (const pkgName of ["agent-client", "agent-react"]) {
  const pkgDir = join(repoRoot, "web", "packages", pkgName)
  const publishDir = join(pkgDir, "publish")
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))

  rmSync(publishDir, { recursive: true, force: true })
  mkdirSync(publishDir, { recursive: true })
  cpSync(join(pkgDir, "dist"), join(publishDir, "dist"), { recursive: true })
  cpSync(join(pkgDir, "README.md"), join(publishDir, "README.md"))
  if (existsSync(join(pkgDir, "public-api.md"))) {
    cpSync(join(pkgDir, "public-api.md"), join(publishDir, "public-api.md"))
  }

  const dependencies = Object.fromEntries(
    Object.entries(pkg.dependencies ?? {}).map(([name, range]) => [
      name,
      range === "workspace:*" ? version : range,
    ]),
  )

  const packageJson = {
    name: pkg.name,
    version,
    description: pkg.description,
    repository: pkg.repository,
    type: pkg.type,
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: pkg.publishConfig.exports,
    files: ["dist", "README.md", "public-api.md"],
    sideEffects: ["**/*.css"],
    publishConfig: { access: "public" },
    dependencies,
    peerDependencies: pkg.peerDependencies,
    peerDependenciesMeta: pkg.peerDependenciesMeta,
  }

  writeFileSync(join(publishDir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`)
  console.log(`已生成 ${publishDir}`)
}
