import { cn } from "@/lib/utils"
import { useConfigStore } from "@/stores/config-store"
import {
  resolveEffectiveTheme,
  sessionsApi,
  userPreferencesApi,
  useRuntimeFeaturesStore,
  useSessionStore,
  useUiStore,
} from "@blade-hq/agent-kit"
import { BookMarked, ChevronDown, LogOut, Moon, Settings, Sun, X } from "lucide-react"
import { useEffect, useRef, useState } from "react"

interface HeaderActionsProps {
  className?: string
  avatarUrl?: string | null
  displayName?: string | null
  bizRoleName?: string | null
  sessionId?: string | null
  sessionMemoryEnabled?: boolean | null
  onLogout: () => void
}

export function HeaderActions({
  className,
  avatarUrl,
  displayName,
  bizRoleName,
  sessionId,
  sessionMemoryEnabled,
  onLogout,
}: HeaderActionsProps) {
  const memoryEnabled = useRuntimeFeaturesStore((state) => state.memoryEnabled)
  const backendUrl = useConfigStore((state) => state.backendUrl)
  const browserUrl = useConfigStore((state) => state.browserUrl)
  const saveConfig = useConfigStore((state) => state.saveConfig)
  const configLoading = useConfigStore((state) => state.loading)
  const theme = useUiStore((state) => state.theme)
  const setTheme = useUiStore((state) => state.setTheme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [menuOpen, setMenuOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [memoryOpen, setMemoryOpen] = useState(false)
  const [backendUrlDraft, setBackendUrlDraft] = useState("")
  const [browserUrlDraft, setBrowserUrlDraft] = useState("")
  const [memoryDefaultEnabled, setMemoryDefaultEnabled] = useState(true)
  const [currentSessionMemoryEnabled, setCurrentSessionMemoryEnabled] = useState(true)
  const [isSavingConfig, setIsSavingConfig] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const userDisplayName = displayName?.trim() || "未登录"
  const roleLabel = bizRoleName?.trim() || null
  const initial = userDisplayName.charAt(0).toUpperCase() || "U"

  useEffect(() => {
    if (!settingsOpen) return
    setBackendUrlDraft(backendUrl)
    setBrowserUrlDraft(browserUrl)
    setCurrentSessionMemoryEnabled(sessionMemoryEnabled !== false)
    void userPreferencesApi
      .getUserPreference("memory.enabled")
      .then((value) => setMemoryDefaultEnabled(value !== "false"))
  }, [settingsOpen, backendUrl, browserUrl, sessionMemoryEnabled])

  const handleSaveConfig = async () => {
    setIsSavingConfig(true)
    try {
      await saveConfig({
        backendUrl: backendUrlDraft.trim(),
        browserUrl: browserUrlDraft.trim(),
      })
      await userPreferencesApi.setUserPreference(
        "memory.enabled",
        memoryDefaultEnabled ? "true" : "false",
      )
      if (sessionId && currentSessionMemoryEnabled !== (sessionMemoryEnabled !== false)) {
        const result = await sessionsApi.updateSessionMemory(
          sessionId,
          currentSessionMemoryEnabled,
        )
        useSessionStore
          .getState()
          .patchSession(sessionId, { memory_enabled: result.memory_enabled })
      }
      setSettingsOpen(false)
    } finally {
      setIsSavingConfig(false)
    }
  }

  useEffect(() => {
    if (!menuOpen) return
    const closeOnPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false)
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false)
      }
    }
    window.addEventListener("pointerdown", closeOnPointerDown)
    window.addEventListener("keydown", closeOnEscape)
    return () => {
      window.removeEventListener("pointerdown", closeOnPointerDown)
      window.removeEventListener("keydown", closeOnEscape)
    }
  }, [menuOpen])

  return (
    <>
      <div ref={menuRef} className={cn("relative", className)}>
        <button
          type="button"
          onClick={() => setMenuOpen((current) => !current)}
          className="inline-flex h-8 items-center gap-2 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] pl-1 pr-2.5 text-[12px] text-[hsl(var(--foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          title="用户菜单"
        >
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt={userDisplayName}
              className="h-6 w-6 rounded-full object-cover"
              referrerPolicy="no-referrer"
            />
          ) : (
            <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[hsl(var(--primary))/0.12] text-[11px] font-medium text-[hsl(var(--primary))]">
              {initial}
            </span>
          )}
          <span className="max-w-24 truncate font-mono">{userDisplayName}</span>
          {roleLabel ? (
            <span className="max-w-20 truncate rounded-full bg-[hsl(var(--accent))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
              {roleLabel}
            </span>
          ) : null}
          <ChevronDown size={13} className="text-[hsl(var(--muted-foreground))]" />
        </button>

        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 top-[calc(100%+8px)] z-40 min-w-40 overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-lg"
          >
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false)
                setSettingsOpen(true)
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
              role="menuitem"
            >
              <Settings size={13} />
              设置
            </button>
            {memoryEnabled && (
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false)
                  setMemoryOpen(true)
                }}
                className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
                role="menuitem"
              >
                <BookMarked size={13} />
                我的记忆
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setTheme(effectiveTheme === "dark" ? "light" : "dark")
                setMenuOpen(false)
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--accent))]"
              role="menuitem"
            >
              {effectiveTheme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
              {effectiveTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
            </button>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false)
                onLogout()
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--accent))]"
              role="menuitem"
            >
              <LogOut size={13} />
              退出登录
            </button>
          </div>
        )}
      </div>

      {memoryOpen && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop overlay, not interactive
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          onClick={() => setMemoryOpen(false)}
        >
          {/* biome-ignore lint/a11y/useKeyWithClickEvents: stop propagation on modal container */}
          <div
            className="h-[min(760px,calc(100vh-2rem))] w-[min(1040px,calc(100vw-2rem))] overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex h-11 items-center justify-between border-b border-[hsl(var(--border))] px-4">
              <div className="font-mono text-sm font-semibold text-[hsl(var(--foreground))]">
                我的记忆
              </div>
              <button
                type="button"
                onClick={() => setMemoryOpen(false)}
                className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                aria-label="关闭记忆弹窗"
              >
                <X size={14} />
              </button>
            </div>
            <iframe
              title="我的记忆"
              src="/memories"
              className="h-[calc(100%-2.75rem)] w-full border-0 bg-[hsl(var(--background))]"
            />
          </div>
        </div>
      )}

      {settingsOpen && (
        // biome-ignore lint/a11y/useKeyWithClickEvents: backdrop overlay, not interactive
        <div
          className="fixed inset-0 z-50 flex items-start justify-end bg-black/40 p-4"
          onClick={() => {
            if (!isSavingConfig) {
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
                      void handleSaveConfig()
                    }
                    if (event.key === "Escape" && !isSavingConfig) {
                      event.preventDefault()
                      setSettingsOpen(false)
                    }
                  }}
                  placeholder="http://localhost:8020"
                  disabled={configLoading || isSavingConfig}
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] focus-visible:ring-offset-2 focus-visible:ring-offset-[hsl(var(--background))]"
                />
                <div className="text-xs text-[hsl(var(--muted-foreground))]">
                  留空时使用当前站点地址
                </div>
              </div>

              <div className="space-y-2">
                <label
                  htmlFor="browser-url-input"
                  className="block text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]"
                >
                  浏览器固定网址
                </label>
                <input
                  id="browser-url-input"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={browserUrlDraft}
                  onChange={(event) => setBrowserUrlDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void handleSaveConfig()
                    }
                    if (event.key === "Escape" && !isSavingConfig) {
                      event.preventDefault()
                      setSettingsOpen(false)
                    }
                  }}
                  placeholder="https://example.com"
                  disabled={configLoading || isSavingConfig}
                  className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-sm text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] focus-visible:ring-offset-2 focus-visible:ring-offset-[hsl(var(--background))]"
                />
                <div className="text-xs text-[hsl(var(--muted-foreground))]">
                  开始聊天后，右侧预览区会自动出现这个网页标签
                </div>
              </div>

              <label className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
                <span className="text-sm text-[hsl(var(--foreground))]">新会话默认使用记忆</span>
                <input
                  type="checkbox"
                  checked={memoryDefaultEnabled}
                  onChange={(event) => setMemoryDefaultEnabled(event.target.checked)}
                  disabled={configLoading || isSavingConfig}
                  className="h-4 w-4 rounded border-[hsl(var(--border))]"
                />
              </label>
              {sessionId && (
                <label className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
                  <span className="text-sm text-[hsl(var(--foreground))]">当前会话使用记忆</span>
                  <input
                    type="checkbox"
                    checked={currentSessionMemoryEnabled}
                    onChange={(event) =>
                      setCurrentSessionMemoryEnabled(event.target.checked)
                    }
                    disabled={configLoading || isSavingConfig}
                    className="h-4 w-4 rounded border-[hsl(var(--border))]"
                  />
                </label>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-[hsl(var(--border))] px-4 py-3">
              <button
                type="button"
                onClick={() => setSettingsOpen(false)}
                disabled={isSavingConfig}
                className="rounded-md px-3 py-1.5 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void handleSaveConfig()}
                disabled={configLoading || isSavingConfig}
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
