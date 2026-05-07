import {
  getSocket,
  useChatStore,
  useSessionStore,
  type MessageContent,
} from "@agent/core"
import { ChatView } from "@agent/core/chat"
import { Loader2, MessageSquare, Scissors } from "lucide-react"
import type { ReactNode } from "react"
import { toast } from "sonner"
import { useResyncSessionSkills } from "../session/useResyncSessionSkills"

interface CenterPanelProps {
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent
}

export function CenterPanel({
  renderAttachments,
  onBeforeSend,
}: CenterPanelProps = {}) {
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const sessions = useSessionStore((s) => s.sessions)
  const activeCompaction = useChatStore((s) =>
    activeSessionId ? (s.activeCompactions[activeSessionId] ?? null) : null,
  )
  const isStreaming = useChatStore((s) =>
    activeSessionId ? (s.isStreaming[activeSessionId] ?? false) : false,
  )
  const { isResyncing, resync } = useResyncSessionSkills(activeSessionId)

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

  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? null
  const isViewer = activeSession?.viewer_role === "viewer"

  const handleCompact = async () => {
    try {
      const result = await getSocket().compact(activeSessionId)
      if (result.status === "disabled") {
        toast.error("压缩已禁用")
        return
      }
      if (result.status === "skipped") {
        toast.info(String(result.message || "对话太短，无需整理"))
        return
      }
      if (result.status === "error" && result.code === 409) {
        toast.error("会话正在对话中/已有压缩任务")
        return
      }
      if (result.status === "error") {
        toast.error(String(result.message || "整理失败"))
      }
    } catch (error) {
      toast.error((error as Error).message || "整理失败")
    }
  }

  return (
    <div className="flex h-full flex-col">
      {!isViewer ? (
        <div className="flex items-center justify-end gap-3 border-b border-[hsl(var(--border))] px-5 py-2">
          <button
            type="button"
            onClick={() => void handleCompact()}
            disabled={Boolean(activeCompaction) || isStreaming}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 text-xs text-[hsl(var(--foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {activeCompaction || isStreaming ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <Scissors size={13} />
            )}
            <span>{activeCompaction ? "整理中…" : isStreaming ? "对话中…" : "整理对话"}</span>
          </button>
        </div>
      ) : null}
      <ChatView
        sessionId={activeSessionId}
        renderAttachments={renderAttachments}
        onBeforeSend={onBeforeSend}
        onResyncSkills={() => void resync()}
        isResyncingSkills={isResyncing}
        onCommand={(commandId) => {
          if (commandId === "resync") {
            void resync()
          }
        }}
      />
    </div>
  )
}
