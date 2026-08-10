import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react()],
  // 前端跑 vite，业务接口转给自己的后端；strictPort 保证起不来就报错
  server: { host: "0.0.0.0", port: 5174, strictPort: true, proxy: { "/api/orders": "http://127.0.0.1:3100" } },
})
