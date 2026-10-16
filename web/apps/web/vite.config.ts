import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"
import { firstScreenReport } from "./vite-plugins/first-screen-report"
import { keepRegExpFeatureDetectionPlugin } from "./vite-plugins/keep-regexp-feature-detection"
import { LEGACY_BROWSER_TARGETS, isLegacyBrowserBuild, resolveBrowserTarget } from "./vite-plugins/legacy-browsers"
import { legacyPostcssPlugins } from "./vite-plugins/legacy-css"
import { legacyPolyfills } from "./vite-plugins/legacy-polyfills"
import { webdavDevPlugin } from "./vite-plugins/webdav-dev-plugin"

const backendUrl = process.env.VITE_BACKEND_URL || "http://localhost:8020"

// 默认 chrome103；VITE_LEGACY_BROWSERS=1 时降到 Chromium 90 / Firefox 78，见 docs/legacy-browser-build.md。
const browserTarget = resolveBrowserTarget()
const legacyBrowserBuild = isLegacyBrowserBuild()

export default defineConfig({
  plugins: [
    keepRegExpFeatureDetectionPlugin(),
    react(),
    tailwindcss(),
    webdavDevPlugin(),
    firstScreenReport(),
    ...(legacyBrowserBuild ? [legacyPolyfills(LEGACY_BROWSER_TARGETS)] : []),
  ],
  css: legacyBrowserBuild ? { postcss: { plugins: legacyPostcssPlugins(LEGACY_BROWSER_TARGETS) } } : undefined,
  build: {
    target: browserTarget,
    cssTarget: browserTarget,
    ...(legacyBrowserBuild ? { cssMinify: "esbuild" as const } : {}),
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
      "/api": {
        target: backendUrl,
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
