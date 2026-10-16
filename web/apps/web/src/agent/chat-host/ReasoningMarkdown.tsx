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
