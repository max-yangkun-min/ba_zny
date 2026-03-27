import { useAuthStore, useSession } from "@agent/core"
import { FolderTree } from "lucide-react"
import { useState } from "react"
import { SessionDetail, SessionDetailTrigger } from "../session/SessionDetail"
import { SessionDropdown } from "../session/SessionDropdown"
import { FileTree } from "../workspace/FileTree"

export function LeftPanel() {
  const { activeSession } = useSession()
  const logout = useAuthStore((s) => s.logout)
  const [historyOpen, setHistoryOpen] = useState(false)

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <div className="border-b px-3 py-3">
        <div className="mb-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          会话
        </div>
        <SessionDropdown />
      </div>
      <div className="flex min-h-0 flex-1 flex-col px-3 py-3">
        <div className="mb-2 flex shrink-0 items-center gap-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          <FolderTree size={12} />
          工作区
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <FileTree sessionId={activeSession?.id ?? null} />
        </div>
      </div>
      {historyOpen && activeSession && (
        <div className="border-t px-3 py-3">
          <SessionDetail session={activeSession} />
        </div>
      )}
      <div className="border-t px-3 py-3">
        <div className="flex items-center justify-between">
          {activeSession ? (
            <SessionDetailTrigger onClick={() => setHistoryOpen((v) => !v)} />
          ) : (
            <span />
          )}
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
