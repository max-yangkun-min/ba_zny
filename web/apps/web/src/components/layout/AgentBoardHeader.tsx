import {
  useAuthStore,
  useConnectionStore,
} from "@/agent"
import { Link } from "wouter"
import { HeaderActions } from "./HeaderActions"
import { VersionBadge } from "./VersionBadge"
import { BrandLogos } from "./BrandLogos"

function getConnectionMeta(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connected") {
    return {
      dotClass: "bg-[hsl(var(--swf-success))]",
      label: "已连接",
      pillClass: "border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]",
    }
  }
  if (status === "connecting") {
    return {
      dotClass: "bg-[hsl(var(--swf-warning))] animate-pulse",
      label: reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      pillClass: "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--swf-warning))]",
    }
  }
  return {
    dotClass: "bg-[hsl(var(--swf-danger))]",
    label: hasEverConnected ? "已断开" : "未连接",
    pillClass: "border-[hsl(var(--swf-danger)/0.3)] bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]",
  }
}

export function AgentBoardHeader() {
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const connectionStatus = useConnectionStore((s) => s.status)
  const reconnectAttempt = useConnectionStore((s) => s.reconnectAttempt)
  const hasEverConnected = useConnectionStore((s) => s.hasEverConnected)
  const connectionMeta = getConnectionMeta(connectionStatus, reconnectAttempt, hasEverConnected)

  return (
    <header className="flex h-14 items-center justify-between border-b border-[hsl(var(--border))] bg-header-bg px-5">
      <div className="flex items-center gap-2.5">
        <Link
          href="/agent-board"
          className="flex items-center gap-1.5 transition-opacity hover:opacity-80"
        >
          <BrandLogos />
        </Link>
        <VersionBadge />
        <div className="flex items-baseline gap-2">
          <span className="text-sm font-extrabold">Blade Factory</span>
          <span className="text-[11px] text-[hsl(var(--muted-foreground))]">应用工厂 v2</span>
        </div>
      </div>

      <div className="flex items-center gap-3 text-[13px] text-[hsl(var(--foreground))]">
        <div
          className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 font-mono text-[11px] ${connectionMeta.pillClass}`}
          title={connectionMeta.label}
        >
          <span className={`inline-block h-2 w-2 rounded-full ${connectionMeta.dotClass}`} />
          <span className="hidden sm:inline">{connectionMeta.label}</span>
        </div>
        <HeaderActions
          avatarUrl={user?.avatar_url}
          displayName={user?.display_name || user?.username}
          onLogout={logout}
        />
      </div>
    </header>
  )
}
