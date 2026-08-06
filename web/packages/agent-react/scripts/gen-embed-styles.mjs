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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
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

const embedTailwind = compile("tailwind.entry.css", "embed.css")
const reactTailwind = compile("tailwind.react.entry.css", "react.css")

const base = readFileSync(join(pkgDir, "src", "style.css"), "utf8")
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
console.log("[agent-react] embed-styles.css / style.full.css 已生成")
