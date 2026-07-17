import {
  useConnectionStore,
  useRuntimeFeaturesStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { PanelRightClose, PanelRightOpen } from "lucide-react"
import type { ReactNode } from "react"
import { useEffect, useState } from "react"
import { toast } from "sonner"
import { getConnectionMeta } from "./connection-utils"
import { SessionActionDialogs } from "./SessionActionDialogs"

interface UnifiedHeaderProps {
  centerContent?: ReactNode
  sidebarCollapsed?: boolean
  onToggleSidebar?: () => void
  onRightPanelCollapsedChange?: (collapsed: boolean, source: "user" | "system") => void
  compact?: boolean
}

export function UnifiedHeader({
  centerContent,
  onRightPanelCollapsedChange,
  compact = false,
}: UnifiedHeaderProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )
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

  const isOwner = session?.viewer_role !== "viewer"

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
        className={`flex shrink-0 items-center justify-between border-b border-[hsl(var(--border))] bg-header-bg px-2 sm:px-4 ${compact ? "h-[46px]" : "h-12"}`}
      >
        <div className="flex items-center" />

        <div className="flex min-w-0 flex-1 items-center justify-center gap-2 px-1 sm:px-4">
          {centerContent}
          <div
            className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2 font-mono text-[11px] ${connectionMeta.pillClass}`}
            title={connectionMeta.label}
          >
            <span
              className={`inline-block h-1.5 w-1.5 rounded-full ${connectionMeta.dotClass}`}
            />
            <span className="hidden md:inline">{connectionMeta.label}</span>
          </div>
        </div>

        <div className="flex items-center gap-1 text-[13px] text-[hsl(var(--foreground))]">
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            title={rightPanelCollapsed ? "显示文件区" : "隐藏文件区"}
            aria-label={rightPanelCollapsed ? "显示文件区" : "隐藏文件区"}
            onClick={() => {
              const nextCollapsed = !rightPanelCollapsed
              toggleRightPanel()
              onRightPanelCollapsedChange?.(nextCollapsed, "user")
            }}
          >
            {rightPanelCollapsed ? <PanelRightOpen size={15} /> : <PanelRightClose size={15} />}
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
