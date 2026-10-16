import type { MermaidConfig } from "mermaid"
import type { DiagramPlugin } from "streamdown"

interface MermaidApi {
  initialize: (config: MermaidConfig) => void
  render: (id: string, source: string) => Promise<{ svg: string }>
}

/** mermaid 插件与 @streamdown/mermaid 的默认配置保持一致。 */
const DEFAULT_CONFIG: MermaidConfig = {
  startOnLoad: false,
  theme: "default",
  securityLevel: "strict",
  fontFamily: "monospace",
  suppressErrorRendering: true,
}

let mermaidPromise: Promise<{ default: MermaidApi }> | null = null

export function loadMermaid(): Promise<{ default: MermaidApi }> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").catch((error: unknown) => {
      mermaidPromise = null
      throw error
    })
  }
  return mermaidPromise
}

export const lazyMermaidPlugin: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid(config) {
    let mergedConfig: MermaidConfig = { ...DEFAULT_CONFIG, ...config }
    let initialized = false
    return {
      initialize(next) {
        mergedConfig = { ...mergedConfig, ...next }
        initialized = false
      },
      async render(id, source) {
        const { default: mermaid } = await loadMermaid()
        if (!initialized) {
          mermaid.initialize(mergedConfig)
          initialized = true
        }
        return mermaid.render(id, source)
      },
    }
  },
}
