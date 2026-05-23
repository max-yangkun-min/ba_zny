import { defineConfig } from "tsup"

export default defineConfig({
  entry: {
    "client/index": "src/client/index.ts",
    "react/index": "src/react/index.ts",
    "react/api/licenses": "src/react/api/licenses.ts",
    "react/api/vibe-coding": "src/react/api/vibe-coding.ts",
    "react/cards/register": "src/react/cards/register.ts",
    "react/components/chat/index": "src/react/components/chat/index.ts",
    "react/components/plan/index": "src/react/components/plan/index.ts",
    "react/components/session/index": "src/react/components/session/index.ts",
    "react/components/workspace/index": "src/react/components/workspace/index.ts",
    "react/devtools/bridge-devtools/index": "src/react/devtools/bridge-devtools/index.ts",
  },
  clean: true,
  dts: true,
  format: ["esm"],
  sourcemap: true,
  splitting: false,
  target: "es2022",
  external: ["react", "react-dom", "@tanstack/react-query"],
})
