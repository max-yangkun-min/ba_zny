import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { webdavDevPlugin } from "./vite-plugins/webdav-dev-plugin"

export default defineConfig({
  plugins: [react(), tailwindcss(), webdavDevPlugin()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
    },
  },
  server: {
    port: 5927,
    strictPort: true,
    proxy: {
      "/api": "http://localhost:8927",
      "/socket.io": {
        target: "http://localhost:8927",
        ws: true,
      },
    },
  },
})
