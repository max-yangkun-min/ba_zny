import { defineConfig } from "tsup"

export default defineConfig({
  entry: { index: "src/index.ts" },
  clean: true,
  dts: false,
  format: ["esm"],
  sourcemap: true,
  target: "es2022",
})
