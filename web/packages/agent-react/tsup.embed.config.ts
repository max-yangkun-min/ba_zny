import { readFileSync } from "node:fs"
import { defineConfig } from "tsup"

const clientPackage = new URL("../agent-client/package.json", import.meta.url)
const packageVersion = JSON.parse(readFileSync(clientPackage, "utf8")).version
const sdkVersion = process.env.BLADE_SDK_VERSION || packageVersion

/**
 * blade-agent.js：纯静态页面用的单文件 IIFE 产物。
 * React 运行时与全部依赖内联；CSS 以文本内联、运行时注入 Shadow DOM。
 * 构建后由 scripts/copy-embed.mjs 拷入 apps/web/public/sdk/（带内容 hash + 稳定别名），
 * 随前端 dist 由后端托管，满足离线断网约束。
 */
export default defineConfig({
  entry: { "blade-agent": "src/embed/entry.ts" },
  outDir: "dist-embed",
  clean: true,
  dts: false,
  format: ["iife"],
  globalName: "__BladeAgentBundle",
  platform: "browser",
  target: "es2020",
  minify: true,
  sourcemap: false,
  // 产物依赖门禁用：scripts/check-embed-deps.mjs 读它检查 IIFE 内联了哪些模块
  metafile: true,
  loader: { ".css": "text" },
  define: {
    "process.env.NODE_ENV": '"production"',
    __BLADE_SDK_VERSION__: JSON.stringify(sdkVersion),
  },
  noExternal: [/.*/],
})
