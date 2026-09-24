import { defineConfig } from "tsup"

export default defineConfig({
  entry: { index: "src/index.ts" },
  clean: true,
  dts: false,
  format: ["esm"],
  sourcemap: true,
  platform: "browser",
  target: "es2022",
  external: ["vue", "@blade-hq/agent-client"],
})
