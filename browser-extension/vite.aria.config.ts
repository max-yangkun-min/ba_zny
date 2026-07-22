import { resolve } from "node:path"
import { defineConfig } from "vite"

// 独立构建 ARIA 语义引擎 content script（需求 6）：把 dom-accessibility-api + aria-query
// 打成本地 IIFE aria-engine.js，输出到扩展根目录，供 manifest 作为 content script 注入。
// 与主 vite.config.ts（打包 sidepanel）分离，避免互相影响。
// 构建：npx vite build --config vite.aria.config.ts
export default defineConfig({
  build: {
    target: "chrome103",
    outDir: ".",
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, "src/content/aria-engine.js"),
      formats: ["iife"],
      name: "__bladeAriaEngine",
      fileName: () => "aria-engine.js",
    },
    minify: true,
  },
})
