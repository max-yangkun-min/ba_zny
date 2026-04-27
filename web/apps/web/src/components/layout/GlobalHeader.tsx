import {
  resolveEffectiveTheme,
  useAuthStore,
  useConnectionStore,
  useSessionStore,
  useUiStore,
  copyToClipboard,
} from "@agent/core"
import { Check, Copy, Lightbulb, LogOut, PenTool, Share2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Link } from "wouter"
import { HeaderActions } from "./HeaderActions"

function getConnectionMeta(
  status: "connecting" | "connected" | "disconnected",
  reconnectAttempt: number,
  hasEverConnected: boolean,
) {
  if (status === "connected") {
    return {
      dotClass: "bg-emerald-400",
      label: "已连接",
      pillClass:
        "border-emerald-500/25 bg-emerald-500/10 text-emerald-300",
    }
  }

  if (status === "connecting") {
    return {
      dotClass: "bg-amber-400 animate-pulse",
      label:
        reconnectAttempt > 0 ? `重连中 ${reconnectAttempt}` : "连接中",
      pillClass:
        "border-amber-500/25 bg-amber-500/10 text-amber-300",
    }
  }

  return {
    dotClass: "bg-rose-400",
    label: hasEverConnected ? "已断开" : "未连接",
    pillClass: "border-rose-500/25 bg-rose-500/10 text-rose-300",
  }
}

export function GlobalHeader() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )
  const mode = useSessionStore((state) =>
    activeSessionId ? (state.modes[activeSessionId] ?? "executing") : "executing",
  )
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const toggleSharing = useSessionStore((state) => state.toggleSharing)
  const theme = useUiStore((state) => state.theme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [copied, setCopied] = useState(false)
  const [handledReconnectAt, setHandledReconnectAt] = useState<number | null>(
    () => useConnectionStore.getState().lastConnectedAt,
  )
  const copyResetTimerRef = useRef<number | null>(null)
  const previousShareScopeRef = useRef<string | null>(null)
  const connectionStatus = useConnectionStore((state) => state.status)
  const reconnectAttempt = useConnectionStore((state) => state.reconnectAttempt)
  const hasEverConnected = useConnectionStore((state) => state.hasEverConnected)
  const lastConnectedAt = useConnectionStore((state) => state.lastConnectedAt)
  const lastDisconnectedAt = useConnectionStore((state) => state.lastDisconnectedAt)

  const title = session?.intent?.trim() || "Blade"
  const isShared = session?.shared ?? false
  const isOwner = session?.viewer_role !== "viewer"
  const shareScope = `${activeSessionId ?? ""}:${isShared ? "shared" : "private"}`
  const connectionMeta = getConnectionMeta(
    connectionStatus,
    reconnectAttempt,
    hasEverConnected,
  )

  useEffect(() => {
    if (previousShareScopeRef.current === shareScope) {
      return
    }
    previousShareScopeRef.current = shareScope
    setCopied(false)
  }, [shareScope])

  useEffect(() => {
    return () => {
      if (copyResetTimerRef.current != null) {
        window.clearTimeout(copyResetTimerRef.current)
      }
    }
  }, [])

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
  }, [
    lastConnectedAt,
    lastDisconnectedAt,
    connectionStatus,
    handledReconnectAt,
  ])

  const handleCopyLink = async () => {
    if (!activeSessionId) return
    const url = `${window.location.origin}/chat/${activeSessionId}`
    const ok = await copyToClipboard(url)
    if (ok) {
      setCopied(true)
      if (copyResetTimerRef.current != null) {
        window.clearTimeout(copyResetTimerRef.current)
      }
      copyResetTimerRef.current = window.setTimeout(() => {
        setCopied(false)
        copyResetTimerRef.current = null
      }, 2000)
    }
  }

  return (
    <>
      <header className="flex h-11 items-center justify-between border-b border-[hsl(var(--border))] bg-header-bg px-5">
        <div className="flex items-center gap-2.5">
          <Link
            href="/chat"
            className="flex items-center gap-1.5 transition-opacity hover:opacity-80"
          >
            <img src={effectiveTheme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"} alt="Blade AI" className="h-6" />
          </Link>
        </div>

        <div className="flex min-w-0 items-center gap-2 px-4">
          {activeSessionId && mode === "planning" && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2.5 py-1 font-mono text-[10px] text-amber-300">
              <Lightbulb size={10} />
              规划模式
            </span>
          )}
          <div className="truncate font-mono text-[12px] text-[hsl(var(--muted-foreground))]">
            {title}
          </div>
          {session && activeSessionId && isOwner && (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void toggleSharing(activeSessionId)}
                className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] transition-colors ${
                  isShared
                    ? "text-emerald-400 hover:bg-emerald-500/10"
                    : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                }`}
              >
                <Share2 size={12} />
                {isShared ? "已分享" : "分享"}
              </button>
              {isShared && (
                <button
                  type="button"
                  onClick={handleCopyLink}
                  className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  title="复制分享链接"
                >
                  {copied ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center gap-3 text-[12px] text-[hsl(var(--foreground))]">
          <div
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-1 font-mono text-[10px] ${connectionMeta.pillClass}`}
            title={connectionMeta.label}
          >
            <span className={`inline-block h-1.5 w-1.5 rounded-full ${connectionMeta.dotClass}`} />
            <span className="hidden sm:inline">{connectionMeta.label}</span>
          </div>
          {user?.avatar_url ? (
            <img
              src={user.avatar_url}
              alt={user.username}
              className="h-6 w-6 rounded-full object-cover"
              referrerPolicy="no-referrer"
            />
          ) : null}
          <span className="font-mono text-[11px] text-[hsl(var(--foreground))]">
            {user?.username || "未登录"}
          </span>
          <HeaderActions />
          <Link
            href="/studio/skill-editor"
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <PenTool size={12} />
            编辑技能
          </Link>
          <button
            type="button"
            onClick={logout}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <LogOut size={12} />
            退出
          </button>
        </div>
      </header>
    </>
  )
}
