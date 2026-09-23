import { MarkdownContent } from "@/agent"
import type { JSX } from "react"
import type { ExtraProps } from "streamdown"
import { CardCodeBlock } from "../../agent/components/card/CardCodeBlock"
import { MermaidDiagram } from "../MermaidDiagram"

type CodeProps = JSX.IntrinsicElements["code"] & ExtraProps

function PreviewCodeBlock({ className, children, ...props }: CodeProps) {
  // MarkdownContent uses CardCodeBlock for code, which replaces Streamdown's built-in
  // code renderer (and its Mermaid branch). Keep that renderer for every other language.
  if (/\blanguage-mermaid\b/.test(className ?? "")) {
    return <MermaidDiagram code={String(children ?? "").replace(/\n$/, "")} />
  }

  return (
    <CardCodeBlock className={className} {...props}>
      {children}
    </CardCodeBlock>
  )
}

const MARKDOWN_PREVIEW_COMPONENTS = { code: PreviewCodeBlock }

export function MarkdownPreview({ content, sessionId, filePath }: { content: string; sessionId?: string; filePath?: string }) {
  return (
    <div className="p-4">
      <MarkdownContent
        sessionId={sessionId}
        baseFilePath={filePath}
        className="prose prose-sm prose-invert max-w-none"
        components={MARKDOWN_PREVIEW_COMPONENTS}
      >
        {content}
      </MarkdownContent>
    </div>
  )
}
