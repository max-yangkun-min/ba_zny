import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath, URL } from "node:url"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

function resolvePocketBaseTarget(): string {
  const instanceFile = ".pb/instance.json"
  if (existsSync(instanceFile)) {
    try {
      const raw = JSON.parse(readFileSync(instanceFile, "utf-8")) as { port?: number }
      if (raw.port) return `http://127.0.0.1:${raw.port}`
    } catch {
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
    strictPort: true,
    allowedHosts: true,
    proxy: {
      "/api": { target: resolvePocketBaseTarget(), changeOrigin: true, ws: true },
      "/_": { target: resolvePocketBaseTarget(), changeOrigin: true },
    },
  },
  build: {
    outDir: "pb_public",
    emptyOutDir: true,
  },
})
