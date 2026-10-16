import { readFileSync } from "node:fs"
import { defineConfig } from "tsup"

const clientPackage = new URL("../agent-client/package.json", import.meta.url)
const packageVersion = JSON.parse(readFileSync(clientPackage, "utf8")).version
const sdkVersion = process.env.BLADE_SDK_VERSION || packageVersion

export default defineConfig({
  entry: { "blade-agent": "src/embed/entry.ts" },
  outDir: "dist-embed",
  clean: true,
  dts: false,
  format: ["iife"],
  globalName: "__BladeAgentBundle",
  platform: "browser",
  target: "es2020",
  minify: true,
  sourcemap: false,
  metafile: true,
  loader: { ".css": "text" },
  define: {
    "process.env.NODE_ENV": '"production"',
    __BLADE_SDK_VERSION__: JSON.stringify(sdkVersion),
  },
  noExternal: [/.*/],
})
