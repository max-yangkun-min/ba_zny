import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  base: "./",
  resolve: {
    alias: {
      // 第一方 agent UI 层已随 SDK 重构迁入 apps/web（见 docs/specs/260720-agent-sdk-v3）。
      // 扩展与 apps/web 同为第一方消费者，直接别名到该源码树；bare 依赖沿文件物理位置
      // 从 web/apps/web/node_modules 解析。后续可抽成独立 workspace 包。
      "#blade-agent-ui": resolve(__dirname, "../web/apps/web/src/agent"),
      // agent/ 树也用 @/* 引 apps/web 的其他模块（#2734），别名一并覆盖，否则在扩展里解析不到。
      // shadcn 组件来自 @blade-hq/ui，同样沿 apps/web/node_modules 解析；样式扫描见 agent/style.css。
      "@": resolve(__dirname, "../web/apps/web/src"),
    },
  },
  plugins: [react(), tailwindcss()],
  root: ".",
  build: {
    target: "chrome103",
    cssTarget: "chrome103",
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        sidepanel: resolve(__dirname, "sidepanel.react.html"),
      },
      output: {
        entryFileNames: "assets/[name].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
})
