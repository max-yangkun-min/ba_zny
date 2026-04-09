import { useConfigStore } from "@/stores/config-store"
import { useAuthStore, useSessionStore } from "@agent/core"
import { Lightbulb, LogOut, PenTool, Settings, X, Zap } from "lucide-react"
import { useEffect, useState } from "react"
import { Link } from "wouter"

export function GlobalHeader() {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const session = useSessionStore((state) =>
    state.sessions.find((item) => item.id === activeSessionId),
  )
  const mode = useSessionStore((state) =>
    activeSessionId ? (state.modes[activeSessionId] ?? "planning") : "planning",
  )
  const user = useAuthStore((state) => state.user)
  const logout = useAuthStore((state) => state.logout)
  const backendUrl = useConfigStore((state) => state.backendUrl)
  const setBackendUrl = useConfigStore((state) => state.setBackendUrl)
  const configLoading = useConfigStore((state) => state.loading)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [backendUrlDraft, setBackendUrlDraft] = useState("")
  const [isSavingBackendUrl, setIsSavingBackendUrl] = useState(false)

  const title = session?.intent?.trim() || "Blade"

  useEffect(() => {
    if (settingsOpen) {
      setBackendUrlDraft(backendUrl)
    }
  }, [settingsOpen, backendUrl])

  const handleSaveBackendUrl = async () => {
    setIsSavingBackendUrl(true)
    try {
      await setBackendUrl(backendUrlDraft.trim())
      setSettingsOpen(false)
    } finally {
      setIsSavingBackendUrl(false)
    }
  }

  return (
    <>
      <header className="flex h-11 items-center justify-between border-b border-[hsl(var(--border))] bg-black px-5">
        <div className="flex items-center gap-2.5">
          <Link
            href="/chat"
            className="flex items-center gap-2 text-[hsl(var(--foreground))] transition-opacity hover:opacity-80"
          >
            <Zap size={15} className="text-emerald-400" fill="currentColor" aria-hidden="true" />
            <span className="font-mono text-sm font-semibold tracking-tight">Blade</span>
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
        </div>

        <div className="flex items-center gap-3 text-[12px] text-[hsl(var(--foreground))]">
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
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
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
                className="rounded-md bg-emerald-500 px-3 py-1.5 text-xs font-medium text-black transition-colors hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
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
