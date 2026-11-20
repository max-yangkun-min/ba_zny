import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(pkgDir, "dist-embed")
const source = join(outDir, "blade-agent.global.js")
const targetDir = join(pkgDir, "..", "..", "apps", "web", "public", "sdk")

const content = readFileSync(source)
const hash = createHash("sha256").update(content).digest("hex").slice(0, 8)

const graph = readdirSync(outDir).find((name) => /^plan-graph\.[0-9a-f]{8}\.js$/.test(name))
if (!graph) throw new Error("找不到独立的计划画布产物")
mkdirSync(targetDir, { recursive: true })
for (const name of readdirSync(targetDir)) {
  if (/^(?:blade-agent|plan-graph)\.[0-9a-f]{8}\.js$/.test(name)) rmSync(join(targetDir, name))
}
writeFileSync(join(targetDir, graph), readFileSync(join(outDir, graph)))
writeFileSync(join(targetDir, `blade-agent.${hash}.js`), content)
writeFileSync(join(targetDir, "blade-agent.js"), content)
console.log(`[agent-react] blade-agent.js 已拷入 ${targetDir}（hash: ${hash}）`)
