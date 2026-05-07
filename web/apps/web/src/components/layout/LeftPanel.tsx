import { useSession } from "@agent/core"
import { useState } from "react"
import { isReplaySession } from "../session/session-utils"
import { SessionDetail, SessionDetailTrigger } from "../session/SessionDetail"
import { SessionDropdown } from "../session/SessionDropdown"
import { SessionSettingsMenu } from "../session/SessionSettingsMenu"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"

export function LeftPanel() {
  const { activeSession } = useSession()
  const [historyOpen, setHistoryOpen] = useState(false)
  const isViewer = activeSession?.viewer_role === "viewer"
  const isReplay = activeSession ? isReplaySession(activeSession) : false

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <div className="border-b px-3 py-3">
        <div className="mb-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
          会话
        </div>
        <SessionDropdown />
      </div>
      <WorkspaceFilesPanel
        key={activeSession?.id ?? "workspace-empty"}
        sessionId={activeSession?.id ?? null}
        className="min-h-0 flex-1 px-3 py-3"
        treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
      />
      {historyOpen && activeSession && !isViewer && (
        <div className="border-t px-3 py-3">
          <SessionDetail session={activeSession} />
        </div>
      )}
      <div className="relative border-t px-3 py-3">
        <div className="flex items-center justify-between gap-2">
          {activeSession && !isViewer ? (
            <SessionDetailTrigger
              onClick={() => setHistoryOpen((v) => !v)}
              showReplayDot={isReplay}
            />
          ) : (
            <span />
          )}
          {activeSession && !isViewer ? <SessionSettingsMenu session={activeSession} /> : null}
        </div>
      </div>
    </div>
  )
}
