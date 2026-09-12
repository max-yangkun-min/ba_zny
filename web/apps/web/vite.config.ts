import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { firstScreenReport } from "./vite-plugins/first-screen-report"
import { webdavDevPlugin } from "./vite-plugins/webdav-dev-plugin"

// 开发代理目标在 Vite 进程侧决定；浏览器仍请求同源 /api、/socket.io。
// 这与产品里的后端地址选择是不同入口——后者已下线，前端不再有地址覆盖能力。
const backendUrl = process.env.VITE_BACKEND_URL || "http://localhost:8020"

export default defineConfig({
  plugins: [react(), tailwindcss(), webdavDevPlugin(), firstScreenReport()],
  build: {
    target: "chrome103",
    cssTarget: "chrome103",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (
            id.includes("/shiki@") ||
            id.includes("/node_modules/shiki/") ||
            id.includes("/@shikijs/")
          ) {
            return "syntax-highlighter"
          }

          if (
            id.includes("/streamdown@") ||
            id.includes("/node_modules/streamdown/") ||
            id.includes("/@streamdown/")
          ) {
            return "markdown-renderer"
          }

          if (id.includes("/docx-preview@") || id.includes("/node_modules/docx-preview/")) {
            return "docx-preview"
          }

          return undefined
        },
      },
    },
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  server: {
    host: true,
    port: 5927,
    strictPort: true,
    allowedHosts: true,
    proxy: {
      "/api-registry": {
        target: process.env.VITE_REGISTRY_URL || "http://localhost:8010",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api-registry/, "/api"),
      },
      "/api": {
        target: backendUrl,
        // 浏览器镜像帧流 /api/sessions/{sid}/browser/stream 走 WebSocket，需代理升级请求
        ws: true,
        configure: (proxy) => {
          proxy.on("error", () => {})
        },
      },
      "/config.json": {
        target: backendUrl,
      },
      "/socket.io": {
        target: backendUrl,
        ws: true,
        configure: (proxy) => {
          proxy.on("error", () => {})
        },
      },
    },
  },
})
