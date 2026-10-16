import vue from "@vitejs/plugin-vue"
import { defineConfig } from "vite"

export default defineConfig({
  server: {
    allowedHosts: true,
  },
  resolve: {
    dedupe: ["vue"],
  },
  plugins: [vue()],
})
