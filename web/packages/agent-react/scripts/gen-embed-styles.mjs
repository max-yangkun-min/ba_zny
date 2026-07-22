// 生成 src/embed/embed-styles.css（gitignored）：
// = 手写基础样式（CSS 变量、布局兜底） + Tailwind 编译出的组件工具类。
// Shadow DOM 注入这一份，宿主页面装不装 Tailwind 都能得到完整视觉。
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

writeFileSync(
  join(pkgDir, "src", "embed", "embed-styles.css"),
  `/* 本文件由 scripts/gen-embed-styles.mjs 生成，请勿手改（已 gitignore）。 */\n${base}\n\n/* ---- Tailwind 编译产物 ---- */\n${tailwind}`,
)
console.log("[agent-react] embed-styles.css 已生成")
