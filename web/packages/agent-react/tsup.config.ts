import { defineConfig } from "tsup"

export default defineConfig({
  entry: { index: "src/index.ts", connectors: "src/connectors.ts", internal: "src/internal.ts", "rich-input": "src/rich-input/index.ts", questions: "src/questions.ts", "tool-details": "src/tool-details.ts" },
  clean: true,
  dts: false,
  format: ["esm"],
  sourcemap: true,
  platform: "browser",
  target: "es2022",
  external: ["react", "react-dom", "@blade-hq/agent-client"],
  noExternal: [/^(?!(?:react|react-dom|@blade-hq\/agent-client)(?:\/|$)).*/],
  loader: { ".css": "copy" },
})
