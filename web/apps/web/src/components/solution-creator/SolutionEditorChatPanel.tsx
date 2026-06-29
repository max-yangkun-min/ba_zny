import { useCallback } from "react"
import type { MessageContent } from "@blade-hq/agent-kit/react"
import { CenterPanel } from "../layout/CenterPanel"
import { buildSolutionEditorAgentContext } from "./useSolutionEditorSync"

function appendHiddenContext(content: MessageContent, context: string): MessageContent {
  if (!context.trim()) return content
  if (typeof content === "string") {
    return content ? `${content}\n\n${context}` : context
  }
  return [...content, { type: "text", text: `\n\n${context}` }]
}

export function SolutionEditorChatPanel({ sessionId }: { sessionId: string }) {
  const onBeforeSend = useCallback((content: MessageContent) => {
    return appendHiddenContext(content, buildSolutionEditorAgentContext())
  }, [])

  return (
    <div className="flex h-full min-h-0 flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--background))]">
      <div className="shrink-0 border-b border-[hsl(var(--border))] px-4 py-3">
        <h3 className="text-sm font-medium text-[hsl(var(--foreground))]">AI 助手</h3>
        <p className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
          可读取左侧工作区文件并写入配置；对话结束后会自动同步到右侧表单
        </p>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        <CenterPanel key={sessionId} onBeforeSend={onBeforeSend} />
      </div>
    </div>
  )
}
