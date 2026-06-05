import { useSession } from "@blade-hq/agent-kit/react"
import { FolderTree, Monitor } from "lucide-react"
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

type BrowseLocation =
  | { type: "workspace" }
  | { type: "home"; subPath?: string }

export function LeftPanel({ showSessionHeader = true, onShareFile, onSyncShare }: LeftPanelProps) {
  const { activeSession } = useSession()
  const [isFactoryTopicSessionPage] = useRoute("/factory/:softwareId/topic/:topicKey/:sessionId")
  const [historyOpen, setHistoryOpen] = useState(false)
  const isViewer = activeSession?.viewer_role === "viewer"
  const isReplay = activeSession ? isReplaySession(activeSession) : false
  const sessionId = activeSession?.id ?? null

  const [location, setLocation] = useState<BrowseLocation>({ type: "workspace" })

  // 当前 FileTree 的 rootPath
  const currentRootPath = location.type === "workspace"
    ? "."
    : location.subPath
      ? `.home/${location.subPath}`
      : ".home"

  // 当前 title（传给 WorkspaceFilesPanel 的 tab 标签）
  const currentTitle = location.type === "workspace" ? "工作区" : "我的文件"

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

      {/* 切换栏：工作区 | 我的文件 始终可见 */}
      <div className="flex items-center gap-0.5 rounded-lg bg-[hsl(var(--muted))]/40 p-0.5 mx-3 mt-2.5 mb-1 text-[11px] font-medium">
        <button
          type="button"
          onClick={() => setLocation({ type: "workspace" })}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 transition-colors ${
            location.type === "workspace"
              ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          <FolderTree size={12} />
          工作区
        </button>
        <button
          type="button"
          onClick={() => setLocation({ type: "home" })}
          className={`flex flex-1 items-center justify-center gap-1.5 rounded-md px-2 py-1.5 transition-colors ${
            location.type === "home"
              ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
              : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
          }`}
        >
          <Monitor size={12} />
          我的文件
        </button>
      </div>

      {/* 统一文件面板 */}
      <WorkspaceFilesPanel
        key={`${sessionId}-${currentRootPath}`}
        sessionId={sessionId}
        className="min-h-0 flex-1 px-3 py-2"
        treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        title={currentTitle}
        rootPath={currentRootPath}
        onShareFile={location.type === "workspace" ? onShareFile : undefined}
      />

      {/* 产物共享区（仅工厂话题页面） */}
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
