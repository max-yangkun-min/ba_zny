import {
  type ChatEnvironment,
  ChatEnvironmentProvider,
  MarkdownContent as SharedMarkdownContent,
  type MarkdownContentProps,
  useChatEnvironment,
} from "@blade-hq/agent-react/internal"
import { type ReactNode, useMemo } from "react"
import { MermaidDiagram } from "@/components/MermaidDiagram"
import { CardCodeBlock } from "../components/card/CardCodeBlock"
import { useHighlightedCodeHtml } from "../lib/code-highlight"

export const markdownEnvironment: ChatEnvironment = {
  useHighlightedCode: useHighlightedCodeHtml,
  MarkdownCode: CardCodeBlock,
  markdownCodeBlocks: { mermaid: MermaidDiagram },
}

export function MarkdownEnvironment({ children }: { children: ReactNode }) {
  const base = useChatEnvironment()
  const value = useMemo(() => ({ ...base, ...markdownEnvironment }), [base])
  return <ChatEnvironmentProvider value={value}>{children}</ChatEnvironmentProvider>
}

export function MarkdownContent(props: MarkdownContentProps) {
  return (
    <MarkdownEnvironment>
      <SharedMarkdownContent {...props} />
    </MarkdownEnvironment>
  )
}
