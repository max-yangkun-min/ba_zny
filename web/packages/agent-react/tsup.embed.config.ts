import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildSync } from "esbuild"
import { defineConfig } from "tsup"

const clientPackage = new URL("../agent-client/package.json", import.meta.url)
const packageVersion = JSON.parse(readFileSync(clientPackage, "utf8")).version
const sdkVersion = process.env.BLADE_SDK_VERSION || packageVersion

const graph = buildSync({
  entryPoints: ["src/embed/plan-graph-chunk.ts"],
  bundle: true,
  write: false,
  format: "iife",
  target: "es2020",
  minify: true,
  jsx: "transform",
}).outputFiles[0].contents
const graphFilename = `plan-graph.${createHash("sha256").update(graph).digest("hex").slice(0, 8)}.js`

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
    __BLADE_PLAN_GRAPH_FILENAME__: JSON.stringify(graphFilename),
  },
  noExternal: [/.*/],
  esbuildPlugins: [{
    name: "embed-plan-graph",
    setup(builder) {
      // Classic scripts can load the canvas from the embed origin without CORS.
      builder.onResolve({ filter: /^\.\/PlanGraph$/ }, (args) => {
        if (args.kind !== "dynamic-import") return
        return { path: fileURLToPath(new URL("src/embed/load-plan-graph.ts", import.meta.url)) }
      })
    },
  }],
  onSuccess: async () => {
    writeFileSync(new URL(`dist-embed/${graphFilename}`, import.meta.url), graph)
  },
})
