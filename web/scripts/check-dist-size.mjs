import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const distDir = join(webRoot, "apps", "web", "dist")

// 上限比当前实际值留了约三成余量：日常改动碰不到，成套资源被误打包时才会撞线。
// 撞线不代表一定是错的，但必须有人看一眼再决定是抬上限还是这批东西压根不该进来。
// 单文件上限被 Monaco 的 ts.worker（TypeScript 编译器全量，6.6 MB）顶着，
// 所以它只拦得住新冒出来的巨型产物，真正的约束在总量上。
const TOTAL_LIMIT_MB = 40
const CHUNK_LIMIT_MB = 7

const FONT_TOTAL_LIMIT_MB = 160
const FONT_FILE_LIMIT_MB = 12
const manifest = JSON.parse(readFileSync(join(webRoot, "apps/web/public/fonts/documents/manifest.json"), "utf8"))
const documentFonts = new Set(manifest.map(({ file }) => {
  if (!/^[a-z0-9-]+\.woff2$/.test(file)) throw new Error(`无效的文档字体文件名：${file}`)
  return join(distDir, "fonts", "documents", file)
}))

const reportOnly = process.argv.includes("--report")

function walk(dir) {
  const files = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(full))
    else files.push({ path: full, size: statSync(full).size })
  }
  return files
}

let files
try {
  files = walk(distDir)
} catch {
  console.error(`找不到 ${relative(webRoot, distDir)}，请先运行 pnpm --filter @agent/web build`)
  process.exit(2)
}

const mb = (bytes) => bytes / 1024 / 1024
const fmt = (bytes) => `${mb(bytes).toFixed(1)} MB`

const total = files.reduce((sum, f) => sum + f.size, 0)

const fontBytes = files.filter(f => documentFonts.has(f.path)).reduce((sum, f) => sum + f.size, 0)
const appBytes = total - fontBytes

const byExt = new Map()
for (const file of files) {
  const ext = file.path.slice(file.path.lastIndexOf(".") + 1)
  byExt.set(ext, (byExt.get(ext) ?? 0) + file.size)
}

console.log(`dist 总体积：${fmt(total)}（应用 ${fmt(appBytes)}，文档字体 ${fmt(fontBytes)}）`)
console.log("按类型：")
for (const [ext, size] of [...byExt].sort((a, b) => b[1] - a[1]).slice(0, 6)) {
  console.log(`  ${ext.padEnd(6)} ${fmt(size)}`)
}
console.log("最大的 10 个文件：")
for (const file of [...files].sort((a, b) => b.size - a.size).slice(0, 10)) {
  console.log(`  ${fmt(file.size).padStart(9)}  ${relative(distDir, file.path)}`)
}

if (reportOnly) process.exit(0)

const problems = []
const distPaths = new Set(files.map(file => file.path))
for (const path of documentFonts) {
  if (!distPaths.has(path)) problems.push(`缺少文档字体 ${relative(distDir, path)}`)
}
if (mb(appBytes) > TOTAL_LIMIT_MB) {
  problems.push(`应用体积 ${fmt(appBytes)} 超过上限 ${TOTAL_LIMIT_MB} MB`)
}
if (mb(fontBytes) > FONT_TOTAL_LIMIT_MB) {
  problems.push(`文档字体 ${fmt(fontBytes)} 超过上限 ${FONT_TOTAL_LIMIT_MB} MB`)
}
for (const file of files) {
  const limit = documentFonts.has(file.path) ? FONT_FILE_LIMIT_MB : CHUNK_LIMIT_MB
  if (mb(file.size) > limit) {
    problems.push(`${relative(distDir, file.path)} 单文件 ${fmt(file.size)} 超过上限 ${limit} MB`)
  }
}

if (problems.length > 0) {
  console.error("\n体积门禁未通过：")
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error(
    "\n先确认多出来的东西是不是真的需要进产物；确认需要再调 scripts/check-dist-size.mjs 的上限。",
  )
  process.exit(1)
}

console.log("\n体积门禁通过。")
