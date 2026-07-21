// 把 IIFE 产物拷入 apps/web/public/sdk/：
// - blade-agent.<hash8>.js：内容寻址文件名，配合前端托管的强缓存
// - blade-agent.js：稳定别名（文档与示例引用它），内容与 hash 版一致
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)))
const source = join(pkgDir, "dist-embed", "blade-agent.global.js")
const targetDir = join(pkgDir, "..", "..", "apps", "web", "public", "sdk")

const content = readFileSync(source)
const hash = createHash("sha256").update(content).digest("hex").slice(0, 8)

mkdirSync(targetDir, { recursive: true })
for (const name of readdirSync(targetDir)) {
  if (/^blade-agent\.[0-9a-f]{8}\.js$/.test(name)) rmSync(join(targetDir, name))
}
writeFileSync(join(targetDir, `blade-agent.${hash}.js`), content)
writeFileSync(join(targetDir, "blade-agent.js"), content)
console.log(`[agent-react] blade-agent.js 已拷入 ${targetDir}（hash: ${hash}）`)
