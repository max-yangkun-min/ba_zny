import { cn } from "@/lib/utils"
import { useConfigStore } from "@/stores/config-store"
import { resolveEffectiveTheme, useUiStore } from "@agent/core"
import { Moon, Settings, Sun, X } from "lucide-react"
import { useEffect, useState } from "react"

interface HeaderActionsProps {
  className?: string
}

export function HeaderActions({ className }: HeaderActionsProps) {
  const backendUrl = useConfigStore((state) => state.backendUrl)
  const browserUrl = useConfigStore((state) => state.browserUrl)
  const saveConfig = useConfigStore((state) => state.saveConfig)
  const configLoading = useConfigStore((state) => state.loading)
  const theme = useUiStore((state) => state.theme)
  const setTheme = useUiStore((state) => state.setTheme)
  const effectiveTheme = resolveEffectiveTheme(theme)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [backendUrlDraft, setBackendUrlDraft] = useState("")
  const [browserUrlDraft, setBrowserUrlDraft] = useState("")
  const [isSavingConfig, setIsSavingConfig] = useState(false)

  useEffect(() => {
    if (!settingsOpen) return
    setBackendUrlDraft(backendUrl)
    setBrowserUrlDraft(browserUrl)
  }, [settingsOpen, backendUrl, browserUrl])

  const handleSaveConfig = async () => {
    setIsSavingConfig(true)
    try {
      await saveConfig({
        backendUrl: backendUrlDraft.trim(),
        browserUrl: browserUrlDraft.trim(),
      })
      setSettingsOpen(false)
    } finally {
      setIsSavingConfig(false)
    }
  }

  return (
    <>
      <div className={cn("flex items-center gap-2", className)}>
        <button
          type="button"
          onClick={() => setTheme(effectiveTheme === "dark" ? "light" : "dark")}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title={effectiveTheme === "dark" ? "切换到浅色模式" : "切换到深色模式"}
        >
          {effectiveTheme === "dark" ? <Sun size={16} /> : <Moon size={16} />}
        </button>
        <button
          type="button"
          onClick={() => setSettingsOpen(true)}
          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title="设置"
        >
          <Settings size={16} />
        </button>
      </div>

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
