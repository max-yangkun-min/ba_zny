// <blade-chat> 的 IIFE（blade-agent.js）依赖门禁。
//
// IIFE 由 tsup noExternal 全量内联，入口能静态到达的模块都会进产物——动态 import
// 在 IIFE 里同样被内联，所以「写成懒加载」保证不了重依赖不进来。富输入（Tiptap /
// ProseMirror）、mermaid、shiki、虚拟列表只给内置 Web 用，必须由宿主经 context 注入，
// 不得出现在 IIFE 的依赖闭包里。这里读 esbuild metafile 的输入模块列表，命中即失败。
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(pkgDir, "dist-embed")
const metafileName = readdirSync(outDir).find((name) => /^metafile-.*\.json$/.test(name))
if (!metafileName) {
  console.error("[agent-react] 找不到 IIFE 的 metafile，请确认 tsup.embed.config.ts 打开了 metafile")
  process.exit(1)
}

const FORBIDDEN = [
  ["/PlanGraph.tsx", "计划画布"],
  ["@tiptap/", "富输入（Tiptap）"],
  ["prosemirror-", "富输入（ProseMirror）"],
  ["/mermaid/", "mermaid"],
  ["/shiki/", "shiki"],
  ["@shikijs/", "shiki"],
  ["@tanstack/react-virtual", "虚拟列表"],
  ["@tanstack/virtual-core", "虚拟列表"],
]

const inputs = Object.keys(JSON.parse(readFileSync(join(outDir, metafileName), "utf8")).inputs)
const hits = []
for (const input of inputs) {
  const found = FORBIDDEN.find(([pattern]) => input.includes(pattern))
  if (found) hits.push(`${found[1]}：${input}`)
}
if (hits.length > 0) {
  console.error("[agent-react] blade-agent.js 不得内联以下重依赖（应由内置 Web 经 context 注入）：")
  for (const hit of hits.slice(0, 20)) console.error(`  - ${hit}`)
  if (hits.length > 20) console.error(`  … 共 ${hits.length} 个模块`)
  process.exit(1)
}
console.log(`[agent-react] blade-agent.js 依赖门禁通过（${inputs.length} 个输入模块）`)
