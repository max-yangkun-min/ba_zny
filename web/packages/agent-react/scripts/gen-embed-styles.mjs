// 生成两份完整样式（都 gitignored）：
// = 手写基础样式（CSS 变量、布局兜底） + Tailwind 编译出的组件工具类。
//
// - src/embed/embed-styles.css：Shadow DOM 注入这一份，<blade-chat> 的宿主页面
//   装不装 Tailwind 都能得到完整视觉。
// - src/style.full.css：React 直接引组件时用这一份。只引 style.css 的话，组件上
//   的 Tailwind class 需要宿主自己的 Tailwind 扫描本包才会生成，宿主没装就只剩
//   blade-chat-* 那点布局兜底——工具块、思考块内部会退化成裸 HTML。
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
const out = join(tmp, "tailwind.css")

execFileSync(
  process.execPath,
  [tailwindCli, "-i", join(pkgDir, "src", "tailwind.entry.css"), "-o", out, "--minify"],
  { stdio: "inherit" },
)

const base = readFileSync(join(pkgDir, "src", "style.css"), "utf8")
const tailwind = readFileSync(out, "utf8")
rmSync(tmp, { recursive: true, force: true })

const full = `${base}\n\n/* ---- Tailwind 编译产物 ---- */\n${tailwind}`
const header = "/* 本文件由 scripts/gen-embed-styles.mjs 生成，请勿手改（已 gitignore）。 */\n"

writeFileSync(join(pkgDir, "src", "embed", "embed-styles.css"), `${header}${full}`)
writeFileSync(join(pkgDir, "src", "style.full.css"), `${header}${full}`)
console.log("[agent-react] embed-styles.css / style.full.css 已生成")
