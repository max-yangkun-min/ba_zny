import {
  resolveEffectiveTheme,
  useAuthStore,
  useConnectionStore,
  useUiStore,
} from "@blade-hq/agent-kit/react"
import { Link } from "wouter"
import { HeaderActions } from "./HeaderActions"
import { VersionBadge } from "./VersionBadge"

function getConnectionMeta(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connected") {
    return {
      dotClass: "bg-emerald-400",
      label: "已连接",
      pillClass: "border-emerald-500/25 bg-emerald-500/10 text-emerald-300",
    }
  }
  if (status === "connecting") {
    return {
      dotClass: "bg-amber-400 animate-pulse",
      label: reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      pillClass: "border-amber-500/25 bg-amber-500/10 text-amber-300",
    }
  }
  return {
    dotClass: "bg-rose-400",
    label: hasEverConnected ? "已断开" : "未连接",
    pillClass: "border-rose-500/25 bg-rose-500/10 text-rose-300",
  }
}

export function AgentBoardHeader() {
  const user = useAuthStore((s) => s.user)
  const logout = useAuthStore((s) => s.logout)
  const theme = useUiStore((s) => s.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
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
          <img
            src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"}
            alt="Blade AI"
            className="h-7"
          />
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
