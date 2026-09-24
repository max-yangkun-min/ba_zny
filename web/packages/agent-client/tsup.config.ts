import { readFileSync } from "node:fs"
import { defineConfig } from "tsup"

const packageVersion = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
).version
const sdkVersion = process.env.BLADE_SDK_VERSION || packageVersion

export default defineConfig({
  entry: { index: "src/index.ts", internal: "src/internal.ts" },
  clean: true,
  dts: false,
  define: { __BLADE_SDK_VERSION__: JSON.stringify(sdkVersion) },
  format: ["esm"],
  sourcemap: true,
  target: "es2022",
})
