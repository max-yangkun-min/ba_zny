import { isSkillEditorSession } from "@/agent/components/session/session-utils"
import {
  compactSession,
  useRuntimeFeaturesStore,
  useSessionDetail,
  useSessionState,
  useSessionStore,
  useUiStore,
  type MessageContent,
} from "@/agent"
import { ChatView } from "@/agent/chat-host/ChatView"
import type { ChatViewClassNames } from "@blade-hq/agent-react/internal"
import { MessageSquare } from "lucide-react"
import { type ReactNode, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import type { RenderMode } from "@/stores/render-mode-store"
import { SessionRewindPopover } from "../session/SessionRewindPopover"
import { SessionTaskCreateHost } from "./SessionTaskCreateHost"
import { SessionStatsSlot } from "../chat/SessionStatsSlot"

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
  initialDraft?: string
  initialDraftKey?: string
  renderMode?: RenderMode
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
  initialDraft,
  initialDraftKey,
  renderMode,
}: CenterPanelProps = {}) {
  const storeActiveSessionId = useSessionStore((s) => s.activeSessionId)
  const activeSessionId = sessionIdOverride ?? storeActiveSessionId
  const activeSession = useSessionDetail(activeSessionId)
  const publicSharingEnabled = useRuntimeFeaturesStore((s) => s.publicSharingEnabled)
  const activeCompaction = useSessionState(
    activeSessionId,
    (s) => s.activeCompaction != null || s.compactionPending,
  )
  const isStreaming = useSessionState(activeSessionId, (s) => s.isStreaming)
  const [, navigate] = useLocation()

  const [rewind, setRewind] = useState<{ sessionId: string; anchorRect: DOMRect | null } | null>(
    null,
  )
  const canRewind =
    !onDoubleEscape && !isSkillEditorSession(activeSession) && activeSession?.viewer_role !== "viewer"

  if (!activeSessionId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4">
        <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-border bg-card">
          <MessageSquare size={22} className="text-muted-foreground" />
        </div>
        <div className="text-center">
          <p className="text-sm font-medium text-foreground">暂无活跃会话</p>
          <p className="mt-1 text-xs text-muted-foreground">
            选择或创建一个会话以开始
          </p>
        </div>
      </div>
    )
  }

  const handleCompact = async () => {
    try {
      const result = await compactSession(activeSessionId)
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
      <SessionTaskCreateHost sessionId={activeSessionId} />
      <ChatView
        sessionId={activeSessionId}
        renderAttachments={renderAttachments}
        onBeforeSend={onBeforeSend}
        inputLabel={chatInputLabel}
        onDoubleEscape={
          onDoubleEscape
          ?? (canRewind
            ? (anchorRect) => setRewind({ sessionId: activeSessionId, anchorRect })
            : undefined)
        }
        composerHint={composerHint}
        composerBanner={composerBanner}
        scrollToStartKey={scrollToStartKey}
        scrollToEntryKey={scrollToEntryKey}
        initialDraft={initialDraft}
        initialDraftKey={initialDraftKey}
        renderMode={renderMode}
        renderComposerStats={
          activeSessionId
            ? (statsSessionId) => <SessionStatsSlot sessionId={statsSessionId} />
            : undefined
        }
        classNames={chatClassNames}
        components={emptyState ? { EmptyState: () => <>{emptyState}</> } : undefined}
        onOpenSkills={() => navigate("/skills")}
        canShareSession={
          publicSharingEnabled
          && activeSession?.viewer_role !== "viewer"
          && !activeSession?.is_persistent
        }
        canCreateBoardTask
        onCommand={(commandId) => {
          if (commandId === "compact") {
            if (activeCompaction || isStreaming) {
              toast.info(activeCompaction ? "对话正在整理中" : "对话中，稍后再整理")
              return
            }
            void handleCompact()
            return
          }
          if (commandId === "open_message_outline") {
            // 两条路径：普通聊天读 uiStore；软件工厂（/p/...）的右侧面板由自己的
            // useWorkspacePanels 本地状态控制，不读这个 store，靠同一事件打开。
            const ui = useUiStore.getState()
            ui.setRightPanelCollapsed(false)
            ui.setActiveRightTab("outline", activeSessionId)
            window.dispatchEvent(
              new CustomEvent("blade:session-action", {
                detail: { commandId, sessionId: activeSessionId },
              }),
            )
            return
          }
          window.dispatchEvent(
            new CustomEvent("blade:session-action", {
              detail: { commandId, sessionId: activeSessionId },
            }),
          )
        }}
      />
      {rewind?.sessionId === activeSessionId ? (
        <SessionRewindPopover
          sessionId={rewind.sessionId}
          anchorRect={rewind.anchorRect}
          onClose={() => setRewind(null)}
        />
      ) : null}
    </div>
  )
}
