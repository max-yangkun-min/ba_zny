#!/usr/bin/env node
// 构建并打包公开 SDK（@blade-hq/agent-client + @blade-hq/agent-react）为 tgz，
// 输出到 examples/react-sdk-example/vendor/，供示例工程以 file: 依赖安装。
// workspace:* 依赖无法直接 pack，因此复用 prepare-sdk-publish.mjs 生成
// 发布形态的 publish/ 目录（版本与依赖已改写），再在其中 npm pack。
import { execFileSync, execSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const PACKAGE_VERSION = "1.1.1"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const webDir = join(root, "web")
const vendorDir = join(root, "examples", "react-sdk-example", "vendor")
const packages = ["agent-client", "agent-react"]

mkdirSync(vendorDir, { recursive: true })
for (const old of readdirSync(vendorDir).filter((f) => f.endsWith(".tgz"))) {
  rmSync(join(vendorDir, old))
}

// CI 已构建同一工作树的 SDK dist；保留默认开发入口的自动构建。
if (!process.argv.includes("--skip-build")) {
  console.log("\n=== 构建 SDK 包 ===")
  // prepare-sdk-publish 为存在的发布包生成目录；Vue/app-preview 也要先有 dist
  const buildPackages = ["agent-client", "agent-react", "agent-vue", "app-preview"]
    .filter((name) => existsSync(join(webDir, "packages", name, "package.json")))
  execSync(`pnpm ${buildPackages.map((name) => `--filter @blade-hq/${name}`).join(" ")} build`, {
    cwd: webDir,
    stdio: "inherit",
  })
}

console.log("\n=== 生成发布目录（publish/）===")
execSync("node scripts/prepare-sdk-publish.mjs", {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, PACKAGE_VERSION },
})

for (const pkgName of packages) {
  const publishDir = join(webDir, "packages", pkgName, "publish")
  console.log(`\n=== 打包 @blade-hq/${pkgName} ===`)
  execSync(`npm pack --pack-destination ${JSON.stringify(vendorDir)}`, {
    cwd: publishDir,
    stdio: "inherit",
  })
  rmSync(publishDir, { recursive: true, force: true })
}

const tgzFiles = readdirSync(vendorDir)
  .filter((f) => f.endsWith(".tgz"))
  .sort()
console.log("\n已产出:")
for (const f of tgzFiles) {
  console.log(`  vendor/${f}`)
}

// Reuse the release preparation and the same tarballs used by the example.
if (process.argv.includes("--check")) {
  execFileSync(process.execPath, [join(root, "scripts/check-sdk-pack.mjs"),
    ...packages.map((name) => join(vendorDir, `blade-hq-${name}-${PACKAGE_VERSION}.tgz`))], {
    cwd: root, stdio: "inherit",
  })
}
