/**
 * 内置 Web 的 Markdown 扩展：业务卡片代码块、shiki 代码高亮、mermaid。叠加在基础聊天环境之上，
 * 只由用到 Markdown 的 chunk 引入（聊天、预览、技能编辑等），不进首屏。
 */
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

/** 内置 Web 页面直接用的 Markdown：agent-react 的 MarkdownContent + 内置 Web 的扩展。 */
export function MarkdownContent(props: MarkdownContentProps) {
  return (
    <MarkdownEnvironment>
      <SharedMarkdownContent {...props} />
    </MarkdownEnvironment>
  )
}
