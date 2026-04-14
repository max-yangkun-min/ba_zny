import { useConfigStore } from "@/stores/config-store"
import {
  useAuthStore,
  useConnectionStore,
  useSessionStore,
  useUiStore,
  copyToClipboard,
} from "@agent/core"
import { Check, Copy, Lightbulb, LogOut, Moon, PenTool, Settings, Share2, Sun, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Link } from "wouter"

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
  const backendUrl = useConfigStore((state) => state.backendUrl)
  const setBackendUrl = useConfigStore((state) => state.setBackendUrl)
  const configLoading = useConfigStore((state) => state.loading)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [backendUrlDraft, setBackendUrlDraft] = useState("")
  const [isSavingBackendUrl, setIsSavingBackendUrl] = useState(false)
  const theme = useUiStore((state) => state.theme)
  const setTheme = useUiStore((state) => state.setTheme)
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
    if (settingsOpen) {
      setBackendUrlDraft(backendUrl)
    }
  }, [settingsOpen, backendUrl])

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

  const handleSaveBackendUrl = async () => {
    setIsSavingBackendUrl(true)
    try {
      await setBackendUrl(backendUrlDraft.trim())
      setSettingsOpen(false)
    } finally {
      setIsSavingBackendUrl(false)
    }
  }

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
            <img src={theme === "dark" ? "/images/logo-dark.png" : "/images/logo.png"} alt="Blade AI" className="h-6" />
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
          <button
            type="button"
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
            title={theme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
          >
            {theme === "dark" ? <Sun size={12} /> : <Moon size={12} />}
          </button>
          <Link
            href="/studio/skills"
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
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <Settings size={12} />
            设置
          </button>
        </div>
      </header>

      {settingsOpen && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop overlay, not interactive
        <div
          className="fixed inset-0 z-50 flex items-start justify-end bg-black/40 p-4"
          onClick={() => {
            if (!isSavingBackendUrl) {
              setSettingsOpen(false)
            }
          }}
        >
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: stop propagation on modal container */}
          <div
            className="mt-10 w-full max-w-sm rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
              <div>
                <div className="font-mono text-sm font-semibold text-[hsl(var(--foreground))]">
                  配置
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                aria-label="关闭设置弹窗"
              >
                <X size={14} />
              </button>
            </div>

            <div className="space-y-3 px-4 py-4">
              <div className="space-y-2">
                <label
                  htmlFor="backend-url-input"
                  className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
                >
                  后端 URL
                </label>
                <input
                  id="backend-url-input"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={backendUrlDraft}
                  onChange={(event) => setBackendUrlDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void handleSaveBackendUrl()
                    }
                    if (event.key === "Escape" && !isSavingBackendUrl) {
                      event.preventDefault()
                      setSettingsOpen(false)
                    }
                  }}
                  placeholder="http://localhost:8927"
                  disabled={configLoading || isSavingBackendUrl}
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] focus-visible:ring-offset-2 focus-visible:ring-offset-[hsl(var(--background))]"
                />
                <div className="text-xs text-[hsl(var(--muted-foreground))]">
                  留空时使用当前站点地址
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[hsl(var(--border))] px-4 py-3">
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                disabled={isSavingBackendUrl}
                className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSaveBackendUrl()}
                disabled={configLoading || isSavingBackendUrl}
                className="rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
              >
                保存
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
