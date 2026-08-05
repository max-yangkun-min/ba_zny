import {
  getSocket,
  useChatStore,
  useRuntimeFeaturesStore,
  useSessionStore,
  type MessageContent,
} from "@/agent"
import { ChatView } from "@/agent/components/chat"
import type { ChatTheme } from "@/agent/components/chat/chat-theme"
import type { ChatViewClassNames } from "@/agent/components/chat/customization"
import { MessageSquare } from "lucide-react"
import type { ReactNode } from "react"
import { toast } from "sonner"
import { useResyncSessionSkills } from "../session/useResyncSessionSkills"

interface CenterPanelProps {
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent
  sessionId?: string
  chatInputLabel?: string
  onDoubleEscape?: (anchorRect: DOMRect | null) => void
  composerHint?: ReactNode
  composerBanner?: ReactNode
  scrollToStartKey?: string | null
  scrollToEntryKey?: string | null
  emptyState?: ReactNode
  chatClassNames?: ChatViewClassNames
  chatTheme?: ChatTheme
  initialDraft?: string
  initialDraftKey?: string
}

export function CenterPanel({
  renderAttachments,
  onBeforeSend,
  sessionId: sessionIdOverride,
  chatInputLabel,
  onDoubleEscape,
  composerHint,
  composerBanner,
  scrollToStartKey,
  scrollToEntryKey,
  emptyState,
  chatClassNames,
  chatTheme,
  initialDraft,
  initialDraftKey,
}: CenterPanelProps = {}) {
  const storeActiveSessionId = useSessionStore((s) => s.activeSessionId)
  const activeSessionId = sessionIdOverride ?? storeActiveSessionId
  const activeSession = useSessionStore((s) =>
    s.sessions.find((session) => session.id === activeSessionId),
  )
  const publicSharingEnabled = useRuntimeFeaturesStore((s) => s.publicSharingEnabled)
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
      <ChatView
        sessionId={activeSessionId}
        renderAttachments={renderAttachments}
        onBeforeSend={onBeforeSend}
        inputLabel={chatInputLabel}
        onDoubleEscape={onDoubleEscape}
        composerHint={composerHint}
        composerBanner={composerBanner}
        scrollToStartKey={scrollToStartKey}
        scrollToEntryKey={scrollToEntryKey}
        initialDraft={initialDraft}
        initialDraftKey={initialDraftKey}
        classNames={chatClassNames}
        theme={chatTheme}
        components={emptyState ? { EmptyState: () => <>{emptyState}</> } : undefined}
        onResyncSkills={() => void resync()}
        isResyncingSkills={isResyncing}
        canShareSession={
          publicSharingEnabled
          && activeSession?.viewer_role !== "viewer"
          && !activeSession?.is_persistent
        }
        onCommand={(commandId) => {
          if (commandId === "resync") {
            void resync()
            return
          }
          if (commandId === "compact") {
            if (activeCompaction || isStreaming) {
              toast.info(activeCompaction ? "对话正在整理中" : "对话中，稍后再整理")
              return
            }
            void handleCompact()
            return
          }
          window.dispatchEvent(
            new CustomEvent("blade:session-action", {
              detail: { commandId, sessionId: activeSessionId },
            }),
          )
        }}
      />
    </div>
  )
}
