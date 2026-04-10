import { useAuthStore, useSession } from "@agent/core"
import { useState } from "react"
import { SessionDetail, SessionDetailTrigger } from "../session/SessionDetail"
import { SessionDropdown } from "../session/SessionDropdown"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"

export function LeftPanel() {
  const { activeSession } = useSession()
  const logout = useAuthStore((s) => s.logout)
  const [historyOpen, setHistoryOpen] = useState(false)
  const isViewer = activeSession?.viewer_role === "viewer"

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <div className="border-b px-3 py-3">
        <div className="mb-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          会话
        </div>
        <SessionDropdown />
      </div>
      {!isViewer ? (
        <WorkspaceFilesPanel
          key={activeSession?.id ?? "workspace-empty"}
          sessionId={activeSession?.id ?? null}
          className="min-h-0 flex-1 px-3 py-3"
          treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center px-3 py-3 text-center text-xs text-[hsl(var(--muted-foreground))]">
          分享会话不提供工作区访问
        </div>
      )}
      {historyOpen && activeSession && !isViewer && (
        <div className="border-t px-3 py-3">
          <SessionDetail session={activeSession} />
        </div>
      )}
      <div className="border-t px-3 py-3">
        <div className="flex items-center justify-between">
          {activeSession && !isViewer ? (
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
