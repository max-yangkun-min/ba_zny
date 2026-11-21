import { isReadOnlySession } from "@blade-hq/agent-client/internal"
import {
  useConnectionStore,
  useRuntimeFeaturesStore,
  useSessionDetail,
  useSessionStore,
  useUiStore,
} from "@/agent"
import { PanelRight } from "lucide-react"
import type { ReactNode } from "react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { SessionSettingsMenu } from "../session/SessionSettingsMenu"
import { SessionTrajectorySwitcher } from "../session/SessionTrajectorySwitcher"
import { getConnectionMeta } from "./connection-utils"
import { SessionActionDialogs } from "./SessionActionDialogs"

interface UnifiedHeaderProps {
  centerContent?: ReactNode
  trailingContent?: ReactNode
  onRightPanelCollapsedChange?: (collapsed: boolean, source: "user" | "system") => void
}

export function UnifiedHeader({
  centerContent,
  trailingContent,
  onRightPanelCollapsedChange,
}: UnifiedHeaderProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionDetail(activeSessionId)
  const publicSharingEnabled = useRuntimeFeaturesStore(
    (state) => state.publicSharingEnabled,
  )

  const rightPanelCollapsed = useUiStore((state) => state.rightPanelCollapsed)
  const toggleRightPanel = useUiStore((state) => state.toggleRightPanel)

  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const lastConnectedAt = useConnectionStore((state) => state.lastConnectedAt)
  const lastDisconnectedAt = useConnectionStore(
    (state) => state.lastDisconnectedAt,
  )

  const [handledReconnectAt, setHandledReconnectAt] = useState<number | null>(
    () => useConnectionStore.getState().lastConnectedAt,
  )

  const isOwner = !isReadOnlySession(null, session)
  const isGroupSession = Boolean(session?.chat_group_id)

  const connectionMeta = getConnectionMeta(
    connectionStatus,
    reconnectAttempt,
    hasEverConnected,
  )

  useEffect(() => {
    if (
      connectionStatus !== "connected" ||
      lastConnectedAt == null ||
      lastDisconnectedAt == null ||
      lastConnectedAt <= lastDisconnectedAt ||
      lastConnectedAt === handledReconnectAt
    ) {
      return
    }

    toast.success("连接已恢复")
    setHandledReconnectAt(lastConnectedAt)
  }, [lastConnectedAt, lastDisconnectedAt, connectionStatus, handledReconnectAt])

  return (
    <>
      <header
        className="flex h-[52px] shrink-0 items-center justify-between border-b border-border bg-header-bg px-2 sm:px-4"
      >
        <div
          className={`flex min-w-0 flex-1 items-center gap-2 px-1 sm:px-4 ${
            isGroupSession ? "justify-start" : "justify-center"
          }`}
        >
          {centerContent}
          {connectionStatus !== "connected" && (
            <div
              className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2 text-[12px] ${connectionMeta.pillClass}`}
              title={connectionMeta.label}
            >
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${connectionMeta.dotClass}`}
              />
              <span className="hidden md:inline">{connectionMeta.label}</span>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 text-[13px] text-foreground">
          {trailingContent}
          <SessionTrajectorySwitcher sessionId={activeSessionId} />
          {activeSessionId && session && isOwner ? (
            <SessionSettingsMenu session={session} side="bottom" />
          ) : null}
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            title={rightPanelCollapsed ? "显示文件区" : "隐藏文件区"}
            aria-label={rightPanelCollapsed ? "显示文件区" : "隐藏文件区"}
            onClick={() => {
              const nextCollapsed = !rightPanelCollapsed
              toggleRightPanel()
              onRightPanelCollapsedChange?.(nextCollapsed, "user")
            }}
          >
            <PanelRight size={16} />
          </button>
        </div>
      </header>
      <SessionActionDialogs
        sessionId={activeSessionId}
        isOwner={isOwner}
        publicSharingEnabled={publicSharingEnabled}
      />
    </>
  )
}
