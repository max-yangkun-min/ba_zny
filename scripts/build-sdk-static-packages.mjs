#!/usr/bin/env node
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { execFileSync } from "node:child_process"

const toolingRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const repoRoot = process.env.BLADE_SOURCE_ROOT || toolingRoot
const webRoot = join(repoRoot, "web")
const outputDir = process.env.SDK_STATIC_OUTPUT_DIR
  ? join(repoRoot, process.env.SDK_STATIC_OUTPUT_DIR)
  : join(webRoot, "apps", "web", "public", "sdk", "npm")
const packageVersion = process.env.PACKAGE_VERSION
if (
  !packageVersion ||
  !/^\d+\.\d+\.\d+(?:-(?:beta|rc)\.(?:0|[1-9]\d*))?$/.test(packageVersion)
) {
  throw new Error(
    `PACKAGE_VERSION 必须来自发布入口的 vYYMM.M.N、vYYMM.0.0-beta.N 或 vYYMM.0.0-rc.N，当前为 ${packageVersion}`,
  )
}

mkdirSync(outputDir, { recursive: true })
for (const name of readdirSync(outputDir)) {
  if (name.endsWith(".tgz") || name === "manifest.json") rmSync(join(outputDir, name))
}

execFileSync(process.execPath, [join(toolingRoot, "scripts", "prepare-sdk-publish.mjs")], {
  cwd: repoRoot,
  env: { ...process.env, BLADE_SOURCE_ROOT: repoRoot, PACKAGE_VERSION: packageVersion },
  stdio: "inherit",
})

const packages = {}
const packageNames = ["agent-client", "agent-react"]
if (existsSync(join(webRoot, "packages", "agent-vue"))) packageNames.push("agent-vue")
if (existsSync(join(webRoot, "packages", "app-preview"))) packageNames.push("app-preview")
for (const name of ['agent-context', 'agent-context-react']) {
  if (existsSync(join(webRoot, 'packages', name, 'package.json'))) packageNames.push(name)
}
for (const pkgName of packageNames) {
  const publishDir = join(webRoot, "packages", pkgName, "publish")
  const output = execFileSync("npm", ["pack", "--pack-destination", outputDir], {
    cwd: publishDir,
    encoding: "utf8",
  })
  const filename = output.trim().split(/\r?\n/).at(-1).split(/[\\/]/).at(-1)
  const stableFilename = `${pkgName}.tgz`
  copyFileSync(join(outputDir, filename), join(outputDir, stableFilename))
  packages[`@blade-hq/${pkgName}`] = { version: JSON.parse(readFileSync(join(publishDir, 'package.json'), 'utf8')).version, file: filename, stable_file: stableFilename }
}

writeFileSync(
  join(outputDir, "manifest.json"),
  `${JSON.stringify(
    {
      schema_version: 2,
      version: packageVersion,
      packages,
      install: `npm install ${packageNames.map((name) => `<本目录>/${name}.tgz`).join(" ")}`,
      offline: "tgz 已内置 SDK 的全部非 peer 运行时依赖；React、React DOM（agent-react）与 Vue（agent-vue）由宿主项目提供",
    },
    null,
    2,
  )}\n`,
)
console.log(`已生成离线 SDK ${packageVersion}：${outputDir}`)
