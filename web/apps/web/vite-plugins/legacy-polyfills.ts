import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { type Plugin, type ResolvedConfig, type Rollup, build } from "vite"

/**
 * 低版本浏览器构建用：把 src/legacy/polyfills.ts 单独打成 IIFE，以 `assets/legacy-polyfills-<hash>.js`
 * 落进产物，并在 index.html 里用普通 <script> 引入。普通脚本在 HTML 解析时同步执行，一定早于
 * 所有 deferred 的 module script。
 *
 * 不能让入口 import 它：Vite 会把同一份 index.html 里的 module script 合并成一个入口，入口静态
 * 依赖的 chunk 先于入口体执行，polyfill 赶不上这些 chunk 顶层的调用（实际踩过：某个静态依赖
 * chunk 顶层的 `list.at(-1)` 在 polyfill 之前执行，整页白屏）。
 *
 * 文件名带内容哈希、放在 assets/ 下：根目录的静态文件在生产形态被缓存一小时（nginx 模板与
 * app.py 的静态服务都是），固定文件名会让升级后的页面继续用旧 polyfill，新代码一旦依赖新补的
 * API 就白屏到缓存过期为止。assets/ 下的哈希文件走的是 immutable 缓存，与其它 chunk 一致。
 */
export function legacyPolyfills(targets: string[]): Plugin {
  let config: ResolvedConfig
  let bundle: { fileName: string; code: string } | undefined

  return {
    name: "legacy-polyfills",
    apply: "build",
    configResolved(resolved) {
      config = resolved
    },
    async buildStart() {
      const result = await build({
        configFile: false,
        root: config.root,
        logLevel: "warn",
        publicDir: false,
        build: {
          target: targets,
          write: false,
          minify: true,
          lib: {
            entry: resolve(config.root, "src/legacy/polyfills.ts"),
            formats: ["iife"],
            name: "__bladeLegacyPolyfills",
            fileName: () => "legacy-polyfills.js",
          },
        },
      })
      const outputs = (Array.isArray(result) ? result : [result]) as Rollup.RollupOutput[]
      const chunk = outputs.flatMap((output) => output.output).find((item) => item.type === "chunk")
      if (!chunk) this.error("legacy polyfills 没有产出任何 chunk")
      const hash = createHash("sha256").update(chunk.code).digest("hex").slice(0, 8)
      bundle = { fileName: `assets/legacy-polyfills-${hash}.js`, code: chunk.code }
    },
    transformIndexHtml() {
      if (!bundle) return []
      return [
        {
          tag: "script",
          attrs: { src: `${config.base}${bundle.fileName}` },
          injectTo: "head-prepend",
        },
      ]
    },
    generateBundle() {
      if (!bundle) return
      this.emitFile({ type: "asset", fileName: bundle.fileName, source: bundle.code })
    },
  }
}
