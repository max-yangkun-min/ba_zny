import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5930,
    strictPort: true,
    // 本地开发：VITE_BACKEND_URL 留空时走同源，由代理转发到 8020 后端
    proxy: {
      "/api": { target: "http://127.0.0.1:8020" },
      "/socket.io": { target: "http://127.0.0.1:8020", ws: true },
    },
  },
})
