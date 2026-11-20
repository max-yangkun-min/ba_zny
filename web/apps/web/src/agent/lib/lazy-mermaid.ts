import type { MermaidConfig } from "mermaid"

interface MermaidApi {
  initialize: (config: MermaidConfig) => void
  render: (id: string, source: string) => Promise<{ svg: string }>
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
