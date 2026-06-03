import { sessionsApi, useSession } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { useRoute } from "wouter"
import { isReplaySession } from "../session/session-utils"
import { SessionDetail, SessionDetailTrigger } from "../session/SessionDetail"
import { SessionDropdown } from "../session/SessionDropdown"
import { SessionSettingsMenu } from "../session/SessionSettingsMenu"
import { WorkspaceFilesPanel } from "../workspace/WorkspaceFilesPanel"

type LeftPanelProps = {
  showSessionHeader?: boolean
  onShareFile?: (path: string, name: string) => Promise<void>
  onSyncShare?: () => Promise<void>
}

export function LeftPanel({ showSessionHeader = true, onShareFile, onSyncShare }: LeftPanelProps) {
  const { activeSession } = useSession()
  const [isFactoryTopicSessionPage] = useRoute("/factory/:softwareId/topic/:topicKey/:sessionId")
  const [historyOpen, setHistoryOpen] = useState(false)
  const isViewer = activeSession?.viewer_role === "viewer"
  const isReplay = activeSession ? isReplaySession(activeSession) : false
  const sessionId = activeSession?.id ?? null

  const { data: homeEntries } = useQuery({
    queryKey: ["file-tree", sessionId, ".home"],
    queryFn: () => sessionsApi.listDir(sessionId!, ".home"),
    enabled: !!sessionId,
  })
  const showHomePanel = homeEntries && homeEntries.length > 0

  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      {showSessionHeader ? (
        <div className="border-b px-3 py-3">
          <div className="mb-2 text-[10px] font-medium tracking-[0.18em] text-[hsl(var(--muted-foreground))] uppercase">
            会话
          </div>
          <SessionDropdown />
        </div>
      ) : null}
      <WorkspaceFilesPanel
        key={activeSession?.id ?? "workspace-empty"}
        sessionId={sessionId}
        className="min-h-0 flex-1 px-3 py-3"
        treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        onShareFile={onShareFile}
      />
      {showHomePanel ? (
        <WorkspaceFilesPanel
          key={`${sessionId}-home`}
          sessionId={sessionId}
          className="max-h-56 border-t px-3 py-3"
          treeContainerClassName="max-h-44 overflow-y-auto"
          title="我的文档"
          rootPath=".home"
        />
      ) : null}
      {isFactoryTopicSessionPage ? (
        <WorkspaceFilesPanel
          key={`${activeSession?.id ?? "workspace-empty"}-share`}
          sessionId={sessionId}
          className="max-h-56 border-t px-3 py-3"
          treeContainerClassName="max-h-44 overflow-y-auto"
          title="产物共享区"
          rootPath=".share"
          readOnly
          allowDelete
          onSync={onSyncShare}
        />
      ) : null}
      {showSessionHeader && historyOpen && activeSession && !isViewer && (
        <div className="border-t px-3 py-3">
          <SessionDetail session={activeSession} />
        </div>
      )}
      {showSessionHeader ? (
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
      ) : null}
    </div>
  )
}
