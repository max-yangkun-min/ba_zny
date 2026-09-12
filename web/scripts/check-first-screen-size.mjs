// 首屏依赖门禁：总 dist 体积和单文件上限都拦不住「重库进了入口的静态依赖图」——
// 2026-09 就是这样：Monaco（3.6MB）和 docx-preview 被移动端预览 / 关闭状态的弹窗
// 静态 import 拉进 modulepreload，首页冷启动白下载，而 check-dist-size 全绿。
//
// 判定用的是构建产物的模块图，不是文件名也不是源码 grep：
//   apps/web/first-screen-report.json 由 vite-plugins/first-screen-report.ts 生成，
//   记录每个 chunk 的静态/动态依赖边与它真正包含的源模块 id。
// 首屏闭包 = 入口 module script 的递归静态 import ∪ index.html 的 modulepreload。
// 后者单看源码看不出来（浏览器对 modulepreload 是照单全收），前者单看 HTML 也看不出来。
//
// 报告里的 chunk 个数也是指标之一：部署的 nginx 是 HTTP/1.1（见 mess_mode/nginx/
// ba-nginx.conf），请求数不是免费的。2026-09 改按需加载后首屏字节从 10.95MB 降到
// 3.94MB，但 chunk 从 22 个变成 69 个（其中 40 个不到 1KB，合计约 13KB）。这是当前
// 分包策略的结果；再动分包参数前先看这两个数有没有一起变差。
//
// 判定能力边界（写清楚，免得把「没报」当成「没有」）：
//   · worker 产物由 Vite 的子构建产出，构建报告里没有它们的模块归属。首屏 chunk 里
//     出现 `new Worker(...)` 一律报出来要求人工确认——门禁无从判断它装了什么。
//   · 「启动时预热」写成 `useEffect(() => { void import(...) }, [])` 时，静态图上和
//     按需加载完全相同，这里只能把它们列为「按需加载」参考项，判断不了时机。这条
//     由 CLAUDE.md 的首屏规则 + 生产浏览器网络记录兜。
//
// 用法：
//   node scripts/check-first-screen-size.mjs          # 判定
//   node scripts/check-first-screen-size.mjs --report # 只打印构成，不判定
import { readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const appRoot = join(webRoot, "apps", "web")
const distDir = join(appRoot, "dist")
const reportPath = join(appRoot, "first-screen-report.json")

const reportOnly = process.argv.includes("--report")

// 首页、登录页和普通文本对话都不该下载这些库的运行时代码或 worker。
// 直接访问终端、图表页或含实际预览的分享页时才允许加载对应能力。
const HEAVY_LIBRARIES = [
  { name: "monaco-editor", match: /(^|\/)node_modules\/monaco-editor\// },
  { name: "@monaco-editor/react", match: /(^|\/)node_modules\/@monaco-editor\/react\// },
  { name: "@monaco-editor/loader", match: /(^|\/)node_modules\/@monaco-editor\/loader\// },
  { name: "docx-preview", match: /(^|\/)node_modules\/docx-preview\// },
  { name: "xlsx-js-style", match: /(^|\/)node_modules\/xlsx-js-style\// },
  { name: "@xterm/xterm", match: /(^|\/)node_modules\/@xterm\// },
  { name: "@novnc/novnc", match: /(^|\/)node_modules\/@novnc\// },
  { name: "recharts", match: /(^|\/)node_modules\/recharts\// },
  { name: "@xyflow/react", match: /(^|\/)node_modules\/@xyflow\// },
]

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    console.error(`读不到 ${label}：${path}\n${error.message}`)
    console.error(
      label === "构建报告"
        ? "先运行 pnpm --filter @agent/web build（报告由 vite 插件在构建时写出）"
        : "先运行 pnpm --filter @agent/web build",
    )
    process.exit(2)
  }
}

const report = readJson(reportPath, "构建报告")
const indexHtml = readFileSync(join(distDir, "index.html"), "utf8")

/** index.html 里浏览器一定会取的资源：入口 module script + 所有 modulepreload。 */
function entryAndPreloadedAssets() {
  const scripts = []
  for (const tag of indexHtml.matchAll(/<script\b[^>]*>/g)) {
    const src = tag[0].match(/\bsrc="([^"]+)"/)
    if (src && /\btype="module"/.test(tag[0])) scripts.push(src[1])
  }
  if (scripts.length !== 1) {
    console.error(`index.html 里的入口 module script 有 ${scripts.length} 个，无法确定首屏入口`)
    process.exit(2)
  }

  // modulepreload 和 preload as=script 都是浏览器照单全收的，两者都要算进首屏。
  const preloaded = []
  for (const tag of indexHtml.matchAll(/<link\b[^>]*>/g)) {
    const isModulePreload = /\brel="modulepreload"/.test(tag[0])
    const isScriptPreload = /\brel="preload"/.test(tag[0]) && /\bas="script"/.test(tag[0])
    if (!isModulePreload && !isScriptPreload) continue
    const href = tag[0].match(/\bhref="([^"]+)"/)
    if (href) preloaded.push(href[1])
  }
  return { entry: scripts[0], preloaded }
}

/**
 * 转成构建报告里的 chunk 键（`assets/xxx.js`）。
 * 不能假设部署在站点根：`base: "./"` 时 href 是 `./assets/x.js`，非根 base 时是
 * `/preview/assets/x.js`。都按最后一个 `assets/` 之后的部分取。
 */
function toAssetName(url) {
  const clean = url.split("?")[0].split("#")[0]
  const marker = "/assets/"
  const index = clean.lastIndexOf(marker)
  if (index >= 0) return `assets/${clean.slice(index + marker.length)}`
  return clean.replace(/^\.?\//, "")
}

const { entry, preloaded } = entryAndPreloadedAssets()
const entryAsset = toAssetName(entry)
const preloadedAssets = preloaded.map(toAssetName)

const chunks = report.chunks
if (!chunks[entryAsset]) {
  console.error(`构建报告里没有入口 chunk ${entryAsset}，报告与 dist 不匹配`)
  process.exit(2)
}

/** 从某个起点出发、按静态 import 边递归走到的全部 chunk。 */
function walkStatic(startAssets) {
  const visited = new Set()
  const queue = [...startAssets]
  while (queue.length > 0) {
    const asset = queue.pop()
    if (visited.has(asset)) continue
    visited.add(asset)
    for (const next of chunks[asset]?.imports ?? []) {
      if (!visited.has(next)) queue.push(next)
    }
  }
  return visited
}

for (const asset of preloadedAssets) {
  if (!chunks[asset] && !asset.endsWith(".css")) {
    console.error(`index.html preload 了构建报告里不存在的 ${asset}`)
    process.exit(2)
  }
}

// 递归静态 import。起点是入口 chunk **和** index.html 预取的 chunk：预取的 chunk
// 自己也会静态 import 别的 chunk，只把预取的文件名并进集合会漏掉它们。
const staticClosure = walkStatic([entryAsset, ...preloadedAssets])

const firstScreen = new Set(staticClosure)
const preloadOnly = preloadedAssets.filter((asset) => !walkStatic([entryAsset]).has(asset))

function sizeOf(asset) {
  try {
    return statSync(join(distDir, asset)).size
  } catch {
    return null
  }
}

const firstScreenFiles = [...firstScreen].filter((asset) => chunks[asset])
let firstScreenBytes = 0
for (const asset of firstScreenFiles) {
  const size = sizeOf(asset)
  if (size === null) {
    console.error(`首屏闭包里的 ${asset} 在 dist 里不存在`)
    process.exit(2)
  }
  firstScreenBytes += size
}

/** chunk → 它包含的重库。按真实源模块 id 归属，不认 chunk 文件名。 */
function heavyLibrariesOf(asset) {
  const modules = chunks[asset]?.modules ?? []
  const found = []
  for (const library of HEAVY_LIBRARIES) {
    if (modules.some((id) => library.match.test(id))) found.push(library.name)
  }
  return found
}

const firstScreenHeavy = new Map()
for (const asset of firstScreenFiles) {
  const libraries = heavyLibrariesOf(asset)
  if (libraries.length > 0) firstScreenHeavy.set(asset, libraries)
}

/**
 * 首屏 chunk 里构造的 worker。
 *
 * worker 产物由 Vite 的独立子构建产出，报告里没有它们的模块归属，所以这里只能确认
 * 「首屏会去取哪个文件」，取到之后装的是什么由人工看。硬性约定把 worker 和运行时
 * 代码并列，宁可直接报出来也不要静默放过。
 */
const firstScreenWorkers = new Map()
for (const asset of firstScreenFiles) {
  let source
  try {
    source = readFileSync(join(distDir, asset), "utf8")
  } catch {
    continue
  }
  // 只看「有没有构造 worker」，不试图认出 worker 文件：`new Worker(w)` 这种间接形态
  // （Monaco 实际用的就是它）里根本没有字面量文件名，认文件名会漏。
  if (!source.includes("new Worker(")) continue
  const referenced = new Set()
  for (const match of source.matchAll(/new Worker\(([^)]{0,200})/g)) {
    for (const url of match[1].matchAll(/["'`]([^"'`]*\.js)["'`]/g)) {
      referenced.add(toAssetName(url[1]))
    }
  }
  firstScreenWorkers.set(asset, [...referenced])
}

// 按需加载侧：从首屏 chunk 出发走完整个动态闭包，而不是只看一跳——否则
// docx-preview 这类「按需 chunk 再静态依赖的库」根本不会出现在报告里。
const dynamicClosure = new Map()
const dynamicQueue = []
for (const asset of firstScreenFiles) {
  for (const next of chunks[asset]?.dynamicImports ?? []) {
    if (!firstScreen.has(next) && !dynamicClosure.has(next)) {
      dynamicClosure.set(next, asset)
      dynamicQueue.push(next)
    }
  }
}
while (dynamicQueue.length > 0) {
  const asset = dynamicQueue.pop()
  // 静态和动态边都跟：Monaco 的语言 chunk 是「按需 chunk 再动态 import」出来的，
  // 只跟静态边会让它们整批不出现在报告里，而报告自称走完了整个动态闭包。
  for (const next of [...(chunks[asset]?.imports ?? []), ...(chunks[asset]?.dynamicImports ?? [])]) {
    if (firstScreen.has(next) || dynamicClosure.has(next)) continue
    dynamicClosure.set(next, asset)
    dynamicQueue.push(next)
  }
}

const dynamicHeavy = new Map()
for (const asset of dynamicClosure.keys()) {
  const libraries = heavyLibrariesOf(asset)
  if (libraries.length > 0) dynamicHeavy.set(asset, libraries)
}

const mb = (bytes) => bytes / 1024 / 1024
const fmt = (bytes) => `${mb(bytes).toFixed(2)} MB`

console.log(`首屏静态闭包：${fmt(firstScreenBytes)}（${firstScreenFiles.length} 个 JS chunk）`)
console.log("构成（按体积）：")
for (const asset of [...firstScreenFiles].sort((a, b) => sizeOf(b) - sizeOf(a)).slice(0, 12)) {
  const labels = heavyLibrariesOf(asset)
  const tag = labels.length > 0 ? `  [${labels.join(", ")}]` : ""
  console.log(`  ${fmt(sizeOf(asset)).padStart(9)}  ${asset}${tag}`)
}

if (preloadOnly.length > 0) {
  console.log("只被 index.html modulepreload、不在入口静态 import 图里的：")
  for (const asset of preloadOnly) {
    const labels = heavyLibrariesOf(asset)
    const tag = labels.length > 0 ? `  [${labels.join(", ")}]` : ""
    console.log(`  ${fmt(sizeOf(asset)).padStart(9)}  ${asset}${tag}`)
  }
}

console.log("首屏闭包内的重库：")
if (firstScreenHeavy.size === 0) {
  console.log("  （无）")
} else {
  for (const [asset, labels] of firstScreenHeavy) {
    console.log(`  ${asset}: ${labels.join(", ")}`)
  }
}

console.log("首屏构造的 worker：")
if (firstScreenWorkers.size === 0) {
  console.log("  （无）")
} else {
  for (const [asset, workers] of firstScreenWorkers) {
    console.log(`  ${asset}${workers.length > 0 ? ` → ${workers.join("、")}` : "（间接构造，文件名不可见）"}`)
  }
}

// 只列出「按需加载」这一侧的构成，用来看清重库各自被谁拉走。它判断不了下载时机：
// 启动时预热写成 import() 时同样出现在这里，那种情况靠生产浏览器网络记录发现。
console.log("按需加载侧的重库（不在首屏静态闭包；不含下载时机判断）：")
if (dynamicHeavy.size === 0) {
  console.log("  （无）")
} else {
  const rows = [...dynamicHeavy].sort((a, b) => sizeOf(b[0]) - sizeOf(a[0]))
  for (const [asset, labels] of rows.slice(0, 15)) {
    const owner = dynamicClosure.get(asset)
    console.log(`  ${fmt(sizeOf(asset)).padStart(9)}  ${asset}: ${labels.join(", ")}  ← ${owner}`)
  }
  if (rows.length > 15) console.log(`  …… 另有 ${rows.length - 15} 个`)
}

if (reportOnly) process.exit(0)

const problems = []
for (const [asset, labels] of firstScreenHeavy) {
  problems.push(`${asset} 把 ${labels.join("、")} 带进了首屏静态闭包`)
}
for (const [asset, workers] of firstScreenWorkers) {
  problems.push(
    `${asset} 在首屏构造 worker（${workers.join("、") || "间接引用，文件名不可见"}），worker 产物没有模块归属记录，无法确认它装了什么；人工确认不是重库后再调整这条判定`,
  )
}
if (problems.length > 0) {
  console.error("\n首屏依赖门禁未通过：")
  for (const problem of problems) console.error(`  - ${problem}`)
  console.error(
    "\n首页、登录页和普通文本对话不该下载这些库。写动态 import 不等于切断了依赖：" +
      "任一静态消费入口（移动端预览、关闭状态的弹窗、聚合导出）都可能重新拉回入口。" +
      "逐个检查消费入口，不要靠给下需资源加 modulepreload 或调 chunk 分组来绕过。",
  )
  process.exit(1)
}

console.log("\n首屏依赖门禁通过。")
