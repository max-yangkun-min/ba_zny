import { useChatGroupsEnabled } from "@/agent/hooks/use-chat-groups-enabled"
import { openRechargeDialog, useRechargeAvailable } from "@/components/recharge/recharge-dialog-store"
import { Button } from "@blade-hq/ui/components/button"
import { useCopy } from "@/agent/lib/pack-copy"
import { isReadOnlySession } from "@blade-hq/agent-client/internal"
import { ChatPanel, type ChatPanelProps } from "@blade-hq/agent-react/internal"
import { useCallback, useEffect, useState } from "react"
import { SessionStatsSlot } from "../../components/chat/SessionStatsSlot"
import { SessionActionDialogs } from "../../components/layout/SessionActionDialogs"
import { SessionRewindPopover } from "../../components/session/SessionRewindPopover"
import { SessionSettingsMenu } from "../../components/session/SessionSettingsMenu"
import { SessionTrajectorySwitcher } from "../../components/session/SessionTrajectorySwitcher"
import { useSessionSurfaceRegistry } from "../../components/session/session-surface-registry"
import {
  resolveSessionRenderMode,
  useRenderModeStore,
} from "../../stores/render-mode-store"
import { isSkillEditorSession } from "../components/session/session-utils"
import { useSessionDetail } from "../runtime/session-cache"
import { useAgentSession, useSessionState } from "../runtime/use-agent-session"
import { useRuntimeFeaturesStore } from "../stores/runtime-features-store"
import { useSessionMode, useSessionStore } from "../stores/session-store"
import { ChatRuntimeEnvironment } from "./chat-environment"

export type ChatViewProps = Omit<ChatPanelProps, "mode" | "onToggleMode">

export function ChatView(props: ChatViewProps) {
  const {
    sessionId,
    renderMode: explicitRenderMode,
    renderComposerStats,
    onDoubleEscape,
    ...restProps
  } = props
  useAgentSession(sessionId)
  const mode = useSessionMode(sessionId)
  const placeholder = useCopy("chat.composer.placeholder")
  const planningPlaceholder = useCopy("chat.composer.planning_placeholder")
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )

  const sessionRenderMode = useRenderModeStore((state) =>
    resolveSessionRenderMode(state, sessionId),
  )
  const showComposerStats = useRenderModeStore((state) => Boolean(state.showComposerStats))
  const effectiveRenderMode = explicitRenderMode ?? sessionRenderMode

  const session = useSessionDetail(sessionId)
  const readOnly = useSessionState(sessionId, (state) => isReadOnlySession(state, session))
  const publicSharingEnabled = useRuntimeFeaturesStore((state) => state.publicSharingEnabled)
  const isOwner = Boolean(session) && !readOnly
  const rechargeAvailable = useRechargeAvailable()
  const balanceError = useSessionState(sessionId, (state) =>
    Boolean(state.errorMessage?.includes("当前模型服务余额不足")),
  )
  const showRecharge = isOwner && rechargeAvailable && balanceError &&
    (!restProps.errorMessage || restProps.errorMessage.includes("当前模型服务余额不足"))

  const hasHeaderMenu = useSessionSurfaceRegistry(
    (state) => (state.headerMenuCountBySession[sessionId] ?? 0) > 0,
  )
  const hasExternalDialogs = useSessionSurfaceRegistry(
    (state) => (state.actionDialogsCountBySession[sessionId] ?? 0) > 0,
  )

  const [rewind, setRewind] = useState<{
    sessionId: string
    anchorRect: DOMRect | null
  } | null>(null)
  const groupsEnabled = useChatGroupsEnabled()
  const canDefaultRewind = groupsEnabled && !isSkillEditorSession(session) && isOwner

  useEffect(() => {
    if (!canDefaultRewind) return
    const handleRewindEvent = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          commandId?: string
          sessionId?: string
          anchorRect?: DOMRect | null
        }>
      ).detail
      if (detail?.commandId !== "rewind_session" || detail.sessionId !== sessionId) return
      setRewind({ sessionId, anchorRect: detail.anchorRect ?? null })
    }
    window.addEventListener("blade:session-action", handleRewindEvent)
    return () => window.removeEventListener("blade:session-action", handleRewindEvent)
  }, [canDefaultRewind, sessionId])

  const shouldRenderStats = effectiveRenderMode === "developer" || showComposerStats
  const effectiveComposerStats = shouldRenderStats
    ? (renderComposerStats ?? ((statsSessionId) => <SessionStatsSlot sessionId={statsSessionId} />))
    : undefined

  return (
    <ChatRuntimeEnvironment>
      {!hasHeaderMenu && session && isOwner ? (
        <div
          data-slot="inline-session-controls"
          className="flex shrink-0 items-center justify-end gap-1.5 px-3 pt-1.5"
        >
          <SessionTrajectorySwitcher sessionId={sessionId} compact />
          <SessionSettingsMenu session={session} side="bottom" variant="inline" />
        </div>
      ) : null}
      <ChatPanel
        {...restProps}
        header={showRecharge ? (
          <>
            <div className="flex justify-end border-b bg-card px-4 py-2">
              <Button size="sm" variant="outline" onClick={openRechargeDialog}>去充值</Button>
            </div>
            {restProps.header}
          </>
        ) : restProps.header}
        placeholder={restProps.placeholder ?? placeholder}
        planningPlaceholder={restProps.planningPlaceholder ?? planningPlaceholder}
        sessionId={sessionId}
        mode={mode}
        onToggleMode={toggleMode}
        renderMode={effectiveRenderMode}
        renderComposerStats={effectiveComposerStats}
        onDoubleEscape={
          onDoubleEscape
          ?? (canDefaultRewind
            ? (anchorRect) => setRewind({ sessionId, anchorRect })
            : undefined)
        }
      />
      {!hasExternalDialogs && session && isOwner ? (
        <SessionActionDialogs
          variant="fallback"
          sessionId={sessionId}
          isOwner={isOwner}
          publicSharingEnabled={publicSharingEnabled}
        />
      ) : null}
      {canDefaultRewind && rewind?.sessionId === sessionId ? (
        <SessionRewindPopover
          sessionId={rewind.sessionId}
          anchorRect={rewind.anchorRect}
          onClose={() => setRewind(null)}
        />
      ) : null}
    </ChatRuntimeEnvironment>
  )
}
