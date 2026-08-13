import { defineConfig } from "tsup"

export default defineConfig({
  entry: {
    index: "src/index.ts",
    vite: "src/vite.ts",
    runtime: "src/runtime/index.ts",
    browser: "src/browser.ts",
  },
  clean: true,
  dts: false,
  external: ["react", "vite"],
  format: ["esm"],
  noExternal: ["react-grab"],
  sourcemap: true,
  target: "es2022",
})
