import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react()],
  // 端口由 blade port acquire 分配；strictPort 保证起不来就报错，
  // 而不是悄悄换一个平台没分配给这个应用的端口。
  server: { host: "0.0.0.0", port: 5173, strictPort: true },
})
