import {
  resolveEffectiveTheme,
  useAuthStore,
  useConnectionStore,
  useRuntimeFeaturesStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { Moon, PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen, Sun } from "lucide-react"
import type { ReactNode } from "react"
import { useEffect, useMemo, useState } from "react"
import { toast } from "sonner"
import { getConnectionMeta } from "./connection-utils"
import { HeaderActions } from "./HeaderActions"
import { SessionActionDialogs } from "./SessionActionDialogs"

interface UnifiedHeaderProps {
  centerContent?: ReactNode
  sidebarCollapsed?: boolean
  onToggleSidebar?: () => void
}

export function UnifiedHeader({ centerContent, sidebarCollapsed, onToggleSidebar }: UnifiedHeaderProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const publicSharingEnabled = useRuntimeFeaturesStore(
    (state) => state.publicSharingEnabled,
  )

  const theme = useUiStore((state) => state.theme)
  const setTheme = useUiStore((state) => state.setTheme)
  const effectiveTheme = resolveEffectiveTheme(theme)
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

  const bizRoleName = useMemo(() => {
    const bizRoleId = session?.biz_role_id?.trim()
    if (!bizRoleId) return null
    return (
      session?.solution?.roles?.find((role) => role.id === bizRoleId)?.name?.trim() ||
      bizRoleId
    )
  }, [session?.biz_role_id, session?.solution?.roles])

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
      <header className="flex h-12 shrink-0 items-center justify-between border-b border-[hsl(var(--border))] bg-header-bg px-2 sm:px-4">
        <div className="flex items-center gap-1">
          {onToggleSidebar && (
            <button
              type="button"
              className="grid h-8 w-8 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              title={sidebarCollapsed ? "显示左侧栏" : "隐藏左侧栏"}
              onClick={onToggleSidebar}
            >
              {sidebarCollapsed ? <PanelLeftOpen size={15} /> : <PanelLeftClose size={15} />}
            </button>
          )}
        </div>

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
            title={effectiveTheme === "dark" ? "切换到亮色" : "切换到暗色"}
            onClick={() => setTheme(effectiveTheme === "dark" ? "light" : "dark")}
          >
            {effectiveTheme === "dark" ? <Sun size={15} /> : <Moon size={15} />}
          </button>
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            title={rightPanelCollapsed ? "显示右侧面板" : "隐藏右侧面板"}
            onClick={toggleRightPanel}
          >
            {rightPanelCollapsed ? <PanelRightOpen size={15} /> : <PanelRightClose size={15} />}
          </button>
          <HeaderActions
            avatarUrl={user?.avatar_url}
            displayName={user?.display_name || user?.username}
            bizRoleName={bizRoleName}
            sessionId={activeSessionId}
            sessionMemoryEnabled={session?.memory_enabled}
            onLogout={logout}
          />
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
