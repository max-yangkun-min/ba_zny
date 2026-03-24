import { useAuthStore, useSession } from "@agent/core"
import { Check, Pencil, X, Zap } from "lucide-react"
import { useEffect, useState } from "react"
import { useConfigStore } from "@/stores/config-store"
import { SessionDetail } from "../session/SessionDetail"
import { SessionDropdown } from "../session/SessionDropdown"
import { FileTree } from "../workspace/FileTree"

export function LeftPanel() {
  const { activeSession, fetchSessions } = useSession()
  const logout = useAuthStore((s) => s.logout)
  const backendUrl = useConfigStore((s) => s.backendUrl)
  const setBackendUrl = useConfigStore((s) => s.setBackendUrl)
  const configLoading = useConfigStore((s) => s.loading)
  const [isEditingBackendUrl, setIsEditingBackendUrl] = useState(false)
  const [isSavingBackendUrl, setIsSavingBackendUrl] = useState(false)
  const [backendUrlDraft, setBackendUrlDraft] = useState(backendUrl)

  useEffect(() => {
    fetchSessions()
  }, [fetchSessions])

  useEffect(() => {
    if (!isEditingBackendUrl) {
      setBackendUrlDraft(backendUrl)
    }
  }, [backendUrl, isEditingBackendUrl])

  const handleSaveBackendUrl = async () => {
    setIsSavingBackendUrl(true)

    try {
      await setBackendUrl(backendUrlDraft.trim())
      setIsEditingBackendUrl(false)
    } finally {
      setIsSavingBackendUrl(false)
    }
  }

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <div className="border-b px-3 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[hsl(var(--primary))]">
            <Zap size={13} className="text-[hsl(var(--primary-foreground))]" fill="currentColor" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-[hsl(var(--foreground))]">
            Blade
          </span>
        </div>
      </div>
      <div className="border-b px-3 py-3">
        <SessionDropdown />
      </div>
      <div className="min-h-0 flex-1 px-3 py-3">
        <FileTree sessionId={activeSession?.id ?? null} />
      </div>
      {activeSession && (
        <div className="border-t">
          <SessionDetail session={activeSession} />
        </div>
      )}
      <div className="border-t px-3 py-3">
        <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-medium tracking-wide text-[hsl(var(--muted-foreground))]">
                后端 URL
              </div>
              {!isEditingBackendUrl ? (
                <div className="mt-1 truncate text-xs text-[hsl(var(--foreground))]">
                  {backendUrl || "留空时使用当前站点"}
                </div>
              ) : (
                <input
                  value={backendUrlDraft}
                  onChange={(event) => setBackendUrlDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault()
                      void handleSaveBackendUrl()
                    }
                    if (event.key === "Escape") {
                      event.preventDefault()
                      setBackendUrlDraft(backendUrl)
                      setIsEditingBackendUrl(false)
                    }
                  }}
                  placeholder="http://localhost:8927"
                  disabled={isSavingBackendUrl}
                  className="mt-2 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-xs text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))]"
                />
              )}
            </div>
            {!isEditingBackendUrl ? (
              <button
                type="button"
                onClick={() => setIsEditingBackendUrl(true)}
                disabled={configLoading}
                className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                aria-label="编辑后端 URL"
              >
                <Pencil size={14} />
              </button>
            ) : (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setBackendUrlDraft(backendUrl)
                    setIsEditingBackendUrl(false)
                  }}
                  disabled={isSavingBackendUrl}
                  className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                  aria-label="取消修改后端 URL"
                >
                  <X size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveBackendUrl()}
                  disabled={isSavingBackendUrl}
                  className="rounded-md p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
                  aria-label="保存后端 URL"
                >
                  <Check size={14} />
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="mt-3 flex justify-end">
          <button
            type="button"
            onClick={logout}
            className="text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
          >
            退出
          </button>
        </div>
      </div>
    </div>
  )
}
