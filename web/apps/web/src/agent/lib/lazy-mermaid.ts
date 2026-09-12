import type { MermaidConfig } from "mermaid"
import type { DiagramPlugin } from "streamdown"

/**
 * 只声明我们真正用到的 mermaid 能力。`typeof import("mermaid")` 这类内联类型会让
 * 依赖藏在签名里，于是这里用结构类型把运行时依赖和类型拆开。
 */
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

/**
 * 懒加载 mermaid。绝大多数消息里没有 ```mermaid 代码块，不该让首屏付这份体积。
 * 加载失败时清空缓存，下一次渲染还能重试。
 */
export function loadMermaid(): Promise<{ default: MermaidApi }> {
  if (!mermaidPromise) {
    mermaidPromise = import("mermaid").catch((error: unknown) => {
      mermaidPromise = null
      throw error
    })
  }
  return mermaidPromise
}

/**
 * 给 Streamdown 用的 mermaid 插件，形状与 @streamdown/mermaid 的 `mermaid` 一致，
 * 但不在模块顶层引入 mermaid：只有真正要渲染图表时才把 mermaid 拉进来。
 */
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
