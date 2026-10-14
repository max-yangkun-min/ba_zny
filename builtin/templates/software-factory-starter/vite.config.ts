import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath, URL } from "node:url"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

// PocketBase 实例地址由 `blade pocketbase start` 分配的动态端口决定，写在
// `.pb/instance.json` 里——开发期读这个文件配代理，不要硬编码端口号（每次
// `blade pocketbase start` 分配的端口都可能不一样，写死了下次启动就连不上）。
// 发布上线后 PocketBase 和前端构建产物同源同端口，这份代理只在开发期生效。
function resolvePocketBaseTarget(): string {
  const instanceFile = ".pb/instance.json"
  if (existsSync(instanceFile)) {
    try {
      const raw = JSON.parse(readFileSync(instanceFile, "utf-8")) as { port?: number }
      if (raw.port) return `http://127.0.0.1:${raw.port}`
    } catch {
      // 文件存在但还没写完整（PocketBase 刚起），走下面的兜底端口。
    }
  }
  return "http://127.0.0.1:8090"
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    host: "0.0.0.0",
    // 开发端口由 lazy_tool_run 的 platform:ports/acquire 分配后填入 server.port；被占用时不要换号。
    strictPort: true,
    // 仅在沙盒内监听，平台网关转发前已校验端口归属。允许网关域名的 Host 与 HMR Origin。
    // 同样的配置需同步 app-dev/pocketbase SKILL.md 的 Vite 示例。
    allowedHosts: true,
    proxy: {
      "/api": { target: resolvePocketBaseTarget(), changeOrigin: true, ws: true },
      "/_": { target: resolvePocketBaseTarget(), changeOrigin: true },
    },
  },
  build: {
    // PocketBase 生产环境直接托管这个目录（--publicDir=pb_public），和 API 同源同端口。
    outDir: "pb_public",
    emptyOutDir: true,
  },
})
