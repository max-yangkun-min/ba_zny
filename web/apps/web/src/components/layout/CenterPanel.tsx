import { useSessionStore, type MessageContent } from "@agent/core"
import { ChatView } from "@agent/core/chat"
import { MessageSquare } from "lucide-react"
import type { ReactNode } from "react"

interface CenterPanelProps {
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent
}

export function CenterPanel({
  renderAttachments,
  onBeforeSend,
}: CenterPanelProps = {}) {
  const activeSessionId = useSessionStore((s) => s.activeSessionId)

  if (!activeSessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
          <MessageSquare size={22} className="text-[hsl(var(--muted-foreground))]" />
        </div>
        <div className="text-center">
          <p className="text-sm font-medium text-[hsl(var(--foreground))]">暂无活跃会话</p>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            选择或创建一个会话以开始
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col">
      <ChatView
        sessionId={activeSessionId}
        renderAttachments={renderAttachments}
        onBeforeSend={onBeforeSend}
      />
    </div>
  )
}
