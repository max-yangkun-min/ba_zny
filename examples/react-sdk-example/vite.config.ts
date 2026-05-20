import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5930,
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8020" },
      "/socket.io": { target: "http://127.0.0.1:8020", ws: true },
    },
  },
})
