// 把静态资源（file-icons 等）从 src 复制到 dist，供发布产物引用。
// 用 node fs.cpSync 替代 `cp -R`：Windows / Linux / CI 跨平台一致，
// 避免 Windows 上 pnpm 用 cmd.exe 跑脚本时 `cp` 不存在导致构建失败。
import { cpSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const src = resolve(pkgRoot, "src/react/assets")
const dest = resolve(pkgRoot, "dist/react/assets")

cpSync(src, dest, { recursive: true })
