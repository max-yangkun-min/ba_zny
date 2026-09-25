// 生成两份完整样式（都 gitignored）：
// = 手写基础样式（CSS 变量、布局兜底） + Tailwind 编译出的组件工具类。
//
// - src/embed/embed-styles.css：Shadow DOM 注入这一份，<blade-chat> 的宿主页面
//   装不装 Tailwind 都能得到完整视觉。
// - src/style.full.css：React 直接引组件时用这一份。只引 style.css 的话，组件上
//   的 Tailwind class 需要宿主自己的 Tailwind 扫描本包才会生成，宿主没装就只剩
//   blade-chat-* 那点布局兜底——工具块、思考块内部会退化成裸 HTML。
//
// 两份的 Tailwind 部分不一样：React 那份不能带 preflight（它会推平宿主整个页面），
// 改用 scoped-preflight.css 把必要的 reset 限定在 .blade-chat 子树内。详见这两个文件。
import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)))
const require = createRequire(import.meta.url)
const tailwindCli = join(
  dirname(require.resolve("@tailwindcss/cli/package.json")),
  "dist",
  "index.mjs",
)
const tmp = mkdtempSync(join(tmpdir(), "blade-embed-css-"))

/** 编译一个 entry，返回 Tailwind 产物文本。 */
function compile(entry, outName) {
  const out = join(tmp, outName)
  execFileSync(
    process.execPath,
    [tailwindCli, "-i", join(pkgDir, "src", entry), "-o", out, "--minify"],
    { stdio: "inherit" },
  )
  return readFileSync(out, "utf8")
}

const embedTailwind = replayPropertiesForShadowDom(compile("tailwind.entry.css", "embed.css"))
const reactTailwind = compile("tailwind.react.entry.css", "react.css")

/**
 * Shadow DOM 里 `@property` 不生效（CSS Properties and Values API 只认文档级样式表）。
 * Tailwind 的 border / ring / shadow / translate 等工具类都靠 `@property` 给 `--tw-*` 变量
 * 注册初始值；注册失效后变量缺省，`border-style: var(--tw-border-style)` 算出来是 none，
 * <blade-chat> 里所有 Tailwind 边框都不显示（#3080），而且不会有任何报错。
 *
 * 这里把产物里每条 `@property` 改写成 `properties` 层里的普通声明：不继承的挂到每个元素，
 * 继承的挂到 :host 由子树继承，没有初始值的写 initial（等价于“未注册时不继承”）。
 * 这就是 Tailwind 给旧浏览器的兜底，只是去掉了 @supports 条件——Chromium 支持 @property，
 * 那段兜底在 Shadow DOM 里反而不生效。properties 层排在最前，工具类照常覆盖。
 */
function replayPropertiesForShadowDom(css) {
  const perElement = []
  const inherited = []
  for (const [, name, body] of css.matchAll(/@property\s+(--[\w-]+)\s*\{([^}]*)\}/g)) {
    let initial = body.match(/initial-value\s*:\s*([^;]+?)\s*(?:;|$)/)?.[1] ?? "initial"
    // 压缩器会把 `0px` 写成 `0`：注册成 <length> 时两者等价，当普通变量用时 `0` 是数字，
    // `calc(1px + var(--tw-ring-offset-width))` 这类表达式就整条失效（ring 与阴影一起消失）。
    if (initial === "0" && /<length/.test(body)) initial = "0px"
    const inherits = /inherits\s*:\s*true/.test(body)
    ;(inherits ? inherited : perElement).push(`${name}:${initial}`)
  }
  if (perElement.length === 0 && inherited.length === 0) {
    throw new Error("[agent-react] embed 产物里找不到 @property，Shadow DOM 兜底无从生成")
  }
  const rules = []
  if (perElement.length > 0) rules.push(`*,::before,::after,::backdrop{${perElement.join(";")}}`)
  if (inherited.length > 0) rules.push(`:host{${inherited.join(";")}}`)
  return `${css}\n/* Shadow DOM 里 @property 不生效，改写成普通声明（见 gen-embed-styles.mjs） */\n@layer properties{${rules.join("")}}\n`
}

// 聊天组件共用的非 Tailwind 规则（Markdown 排版、动画）。内置 Web 直接 @import 同一个文件；
// SDK 产物里放进最后一层，跟内置 Web 里「不分层、压过工具类」的效果一致，接入方的普通 CSS 仍然更高。
// 内置 Web 总在 <html> 上写 data-theme（light / dark），chat.css 的浅色规则就挂在 `[data-theme="light"]`
// 下；SDK 浅色是默认、不写属性，所以这里改成「不在深色里」：根节点自己或祖先带 data-theme="dark" 才算深色。
const SDK_LIGHT_SCOPE = '.blade-chat:not([data-theme="dark"], [data-theme="dark"] *)'
const chatCss = readFileSync(join(pkgDir, "src", "chat.css"), "utf8").replaceAll('[data-theme="light"]', SDK_LIGHT_SCOPE)
const chatRules = `@layer blade-chat-overrides {\n${chatCss}\n}\n`
const base = `${readFileSync(join(pkgDir, "src", "style.css"), "utf8")}\n${chatRules}`
// scoped reset 必须排在 style.css 前面，否则会盖掉同优先级的 blade-chat-* 兜底样式。
const scopedPreflight = readFileSync(join(pkgDir, "src", "scoped-preflight.css"), "utf8")
rmSync(tmp, { recursive: true, force: true })

const header = "/* 本文件由 scripts/gen-embed-styles.mjs 生成，请勿手改（已 gitignore）。 */\n"

writeFileSync(
  join(pkgDir, "src", "embed", "embed-styles.css"),
  `${header}${base}\n\n/* ---- Tailwind 编译产物 ---- */\n${embedTailwind}`,
)
writeFileSync(
  join(pkgDir, "src", "style.full.css"),
  `${header}${scopedPreflight}\n${base}\n\n/* ---- Tailwind 编译产物（无 preflight） ---- */\n${reactTailwind}`,
)

// ------------------------------------------------------------------ 锚点校验
// 语义锚点（blade-chat-*）是 README 里写明的公开契约，也是接入方写覆盖样式的唯一
// 稳定抓手。两类静默事故都在这里拦下来：
//   1. 组件里新加了锚点但没登记进 style.css 顶部的清单——没人知道它可以被选中，
//      到了 R1 收敛兜底样式时又会被当成无主 class 删掉；
//   2. 清单里的锚点在某份产物里找不到——生成步骤坏了（比如漏拼 base），三份产物
//      里有一份静默变成空壳。
// 所以删掉任何一个锚点（组件里的类，或清单里的一行）都必须让构建失败。
const ANCHOR_MARKER = "@blade-chat-anchors"
const PART_PATTERN = /part="([a-z0-9-]+)"/g
const QUOTED = /"([^"\\\n]*)"|'([^'\\\n]*)'|`([^`\\\n]*)`/g
const ANCHOR_TOKEN = /^blade-chat(?:-[a-z0-9]+)*$/

/**
 * 源码（.ts/.tsx）里真正落在元素上的锚点。
 *
 * 只认字符串字面量里**独立成词**的锚点：注释里的 `blade-chat-*`（一个通配写法）、
 * 模块路径 `./blade-chat-element`、自定义元素标签 `<blade-chat>` 都不算——它们
 * 长得像锚点但没有任何元素带这个类，登记进来反而是假契约。
 */
function collectSourceAnchors() {
  const found = new Map()
  for (const file of sourceFiles(join(pkgDir, "src"))) {
    const label = relative(pkgDir, file)
    // 先去掉注释：文档里用反引号写的锚点名（`.blade-chat-tool-header`）不是 DOM 上的类，
    // 留着会让"这个锚点还在"变成假象，校验也就白设了。
    const text = readFileSync(file, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
    for (const match of text.matchAll(QUOTED)) {
      const literal = match[1] ?? match[2] ?? match[3] ?? ""
      for (const token of literal.split(/\s+/)) {
        if (ANCHOR_TOKEN.test(token) && !found.has(token)) found.set(token, label)
      }
    }
  }
  return found
}

/** style.css 顶部清单登记的锚点（只认标记之后、注释结束之前的那些行）。 */
function collectDeclaredAnchors(css) {
  const start = css.indexOf(ANCHOR_MARKER)
  if (start < 0) return null
  const end = css.indexOf("*/", start)
  return new Set(
    css
      .slice(start + ANCHOR_MARKER.length, end < 0 ? undefined : end)
      .split("\n")
      .map((line) => line.trim().replace(/^\*\s*/, ""))
      .filter((line) => /^blade-chat[a-z0-9-]*$/.test(line)),
  )
}

function sourceFiles(dir) {
  const entries = readdirSync(dir, { withFileTypes: true })
  return entries.flatMap((entry) => {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.tsx?$/.test(entry.name) ? [full] : []
  })
}

// 层序也要在这里守住。Tailwind 的 --tw-* 初始值层（properties）必须排在 utilities 之前：
// 缺了它时层序由第一次声明决定，properties 会被追加到最后，在缺 @property 支持的浏览器里
// 用 `* { --tw-translate-x: 0 }` 把工具类设的 translate / ring / shadow 变量初始化掉。
// 这条没法用 Chromium 端到端跑出来（新版浏览器走 @property 分支、@supports 不成立），
// 所以直接校验产物里的第一条 @layer 声明。
const REQUIRED_LAYERS = ["properties", "theme", "base", "components", "utilities"]

function checkLayerOrder(name, text) {
  const declared = text.match(/@layer ([a-z, -]+);/)?.[1]
  if (!declared) return [`${name} 里找不到 @layer 顺序声明`]
  const order = declared.split(",").map((layer) => layer.trim())
  const failures = []
  for (const required of REQUIRED_LAYERS) {
    if (!order.includes(required)) failures.push(`${name} 的层序里缺 ${required}`)
  }
  const at = (layer) => order.indexOf(layer)
  for (const [before, after] of [
    ["properties", "utilities"],
    ["components", "utilities"],
    ["utilities", "blade-chat-overrides"],
  ]) {
    if (at(before) >= 0 && at(after) >= 0 && at(before) > at(after)) {
      failures.push(`${name} 的层序把 ${before} 排在 ${after} 之后`)
    }
  }
  return failures
}

const products = [
  ["src/style.css", base],
  ["src/style.full.css", readFileSync(join(pkgDir, "src", "style.full.css"), "utf8")],
  ["src/embed/embed-styles.css", readFileSync(join(pkgDir, "src", "embed", "embed-styles.css"), "utf8")],
]
const declared = collectDeclaredAnchors(base)
const failures = []

if (!declared) {
  failures.push(`src/style.css 里找不到锚点清单标记 ${ANCHOR_MARKER}`)
} else {
  const source = collectSourceAnchors()
  for (const [anchor, file] of source) {
    if (!declared.has(anchor)) {
      failures.push(`${file} 用了锚点 ${anchor}，但 src/style.css 的清单里没有登记`)
    }
  }
  for (const [name, text] of products) failures.push(...checkLayerOrder(name, text))
  for (const anchor of declared) {
    if (!source.has(anchor)) {
      failures.push(`src/style.css 的清单登记了 ${anchor}，但源码里没有元素带这个类`)
    }
    for (const [name, text] of products) {
      if (!text.includes(anchor)) failures.push(`${name} 里找不到锚点 ${anchor}`)
    }
  }
  // part 名和锚点必须是同一套名字：接入方按文档从锚点推 part 名，漂了就只能干看着。
  // 根容器的锚点是 blade-chat，去掉前缀不剩什么，约定用 root。
  for (const file of sourceFiles(join(pkgDir, "src"))) {
    const text = readFileSync(file, "utf8")
    for (const [, part] of text.matchAll(PART_PATTERN)) {
      const anchor = part === "root" ? "blade-chat" : `blade-chat-${part}`
      if (!declared.has(anchor)) {
        failures.push(
          `${relative(pkgDir, file)} 里的 part="${part}" 对不上锚点 ${anchor}（part 名 = 锚点去掉 blade-chat- 前缀，根容器固定用 root）`,
        )
      }
    }
  }
}

if (failures.length > 0) {
  console.error("[agent-react] 语义锚点校验失败：")
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log(
  `[agent-react] 语义锚点校验通过（${declared.size} 个锚点，三份产物齐全）`,
)
console.log("[agent-react] embed-styles.css / style.full.css 已生成")
