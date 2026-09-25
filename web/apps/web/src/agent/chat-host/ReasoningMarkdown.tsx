/**
 * 思考过程的 Markdown 渲染（内置 Web 注入）：streamdown + 数学公式 + mermaid + 业务卡片代码块。
 * 这些重依赖只在内置 Web 的聊天 chunk 里，不进 <blade-chat>。
 */
import { cjk } from "@streamdown/cjk"
import { math } from "@streamdown/math"
import { Streamdown } from "streamdown"
import { CardCodeBlock } from "../components/card/CardCodeBlock"
import { lazyMermaidPlugin } from "../lib/lazy-mermaid"
import { streamdownMarkdownOptions } from "../lib/streamdown-options"

const streamdownPlugins = { cjk, math, mermaid: lazyMermaidPlugin }
const streamdownComponents = { code: CardCodeBlock }

export function ReasoningMarkdown({ children }: { children: string }) {
  return (
    <Streamdown {...streamdownMarkdownOptions} components={streamdownComponents} plugins={streamdownPlugins}>
      {children}
    </Streamdown>
  )
}
