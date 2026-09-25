// 把两份样式拷进 dist/：style.css（手写兜底）与 style.full.css（兜底 + Tailwind 产物）。
// style.full.css 由 gen-embed-styles.mjs 生成，所以本脚本必须排在 build:embed 之后。
import { copyFileSync, existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)))

for (const name of ["style.css", "style.full.css", "chat.css"]) {
  const source = join(pkgDir, "src", name)
  if (!existsSync(source)) {
    console.error(`[agent-react] 缺少 src/${name}，请先执行 build:embed`)
    process.exit(1)
  }
  copyFileSync(source, join(pkgDir, "dist", name))
}
console.log("[agent-react] style.css / style.full.css 已拷入 dist")
