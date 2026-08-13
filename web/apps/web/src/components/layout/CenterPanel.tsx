import {
  getSocket,
  useChatStore,
  useRuntimeFeaturesStore,
  useSessionStore,
  type MessageContent,
} from "@/agent"
import { ChatView } from "@/agent/components/chat"
import type { ChatViewClassNames } from "@/agent/components/chat/customization"
import {
  clearSessionAnalyticsContext,
  setSessionAnalyticsContext,
  type ProductSurface,
} from "@/agent/lib/analytics"
import { MessageSquare } from "lucide-react"
import { type ReactNode, useLayoutEffect, useState } from "react"
import { toast } from "sonner"
import type { RenderMode } from "@/stores/render-mode-store"
import { SessionRewindPopover } from "../session/SessionRewindPopover"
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
  initialDraft?: string
  initialDraftKey?: string
  renderMode?: RenderMode
  analyticsSurface?: ProductSurface
  analyticsProjectId?: string | number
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
  analyticsSurface = "chat",
  analyticsProjectId,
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

  useLayoutEffect(() => {
    if (!activeSessionId) return
    const context = setSessionAnalyticsContext(activeSessionId, {
      surface: analyticsSurface,
      ...(analyticsProjectId == null ? {} : { projectId: analyticsProjectId }),
    })
    return () => {
      clearSessionAnalyticsContext(activeSessionId, context)
    }
  }, [activeSessionId, analyticsProjectId, analyticsSurface])

  // 历史回溯入口：对话页和软件工厂都是走这条路径拿到入口的。
  // 状态里记住是哪个会话打开的，切换会话时弹层自然消失，不用副作用去关。
  const [rewind, setRewind] = useState<{ sessionId: string; anchorRect: DOMRect | null } | null>(
    null,
  )
  // 技能编辑器的回溯语义不一样（可以连技能文件一起恢复，时间线不分叉），要按会话
  // 认，不能只看调用方有没有传 onDoubleEscape——它的 embed 布局就没有传，光看
  // handler 会把通用回溯装到技能编辑器会话上，把旧对话配上新文件。
  const isSkillEditorSession =
    activeSession?.solution_id === "skill_editor"
    || activeSession?.template_id === "skill_editor"
  const canRewind =
    !onDoubleEscape && !isSkillEditorSession && activeSession?.viewer_role !== "viewer"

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
        classNames={chatClassNames}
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
