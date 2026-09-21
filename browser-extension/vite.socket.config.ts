import { resolve } from "node:path"
import { defineConfig } from "vite"

export default defineConfig({
  build: {
    target: "chrome103",
    outDir: "dist",
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, "src/bg/socket-command.ts"),
      formats: ["es"],
      fileName: () => "socket-command.js",
    },
  },
})
