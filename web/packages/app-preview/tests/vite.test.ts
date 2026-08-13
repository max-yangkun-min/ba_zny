import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { build, type Rollup } from "vite"
import { describe, expect, it } from "vitest"

import { bladeAppPreview } from "../src/vite"

describe("bladeAppPreview", () => {
  it("injects a virtual runtime with resolved local roots", () => {
    const plugin = bladeAppPreview({ parentOrigin: "https://blade.example", workspaceRoot: "/workspace" })
    const configResolved = plugin.configResolved
    if (typeof configResolved !== "function") throw new Error("missing configResolved hook")
    configResolved.call({} as never, { root: "/workspace/project" } as never)

    const load = plugin.load
    if (typeof load !== "function") throw new Error("missing load hook")
    const source = load.call({} as never, "\0virtual:blade-app-preview")
    expect(source).toContain("installPreviewRuntime")
    expect(source).toContain("@blade-hq/app-preview/browser")
    expect(source).toContain('"viteRoot":"/workspace/project"')
    expect(source).toContain('"workspaceRoot":"/workspace"')
    expect(source).toContain('"parentOrigin":"https://blade.example"')
  })

  it("builds a React 19 page with the injected browser runtime", async () => {
    const result = await build({
      root: fileURLToPath(new URL("./fixtures/vite-app", import.meta.url)),
      logLevel: "silent",
      plugins: [react(), bladeAppPreview()],
      build: { write: false },
    })
    const outputs = (result as Rollup.RollupOutput).output
    const html = outputs.find((output) => output.fileName === "index.html")
    const javascript = outputs
      .filter((output): output is Rollup.OutputChunk => output.type === "chunk")
      .map((output) => output.code)
      .join("\n")

    expect(html?.type).toBe("asset")
    expect(String(html && "source" in html ? html.source : "")).not.toContain("virtual:blade-app-preview")
    expect(javascript).toContain("__bladePreview")
    expect(javascript).toContain("React 19")
  })
})
