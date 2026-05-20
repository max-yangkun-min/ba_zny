import {
  sessionsApi,
  useBackgroundTasks,
  useSession,
  useTaskStore,
  type Task,
} from "@bladeai/agent-kit"
import { SessionDetail, SessionDetailTrigger } from "@bladeai/agent-kit/session"
import { WorkspaceFilesPanel } from "@bladeai/agent-kit/workspace"
import { useEffect, useState } from "react"

const EMPTY_TASKS: Task[] = []

export function InspectorColumn() {
  const { activeSessionId, activeSession } = useSession()
  const [historyOpen, setHistoryOpen] = useState(false)
  const { data: backgroundTasks, refetch } = useBackgroundTasks(activeSessionId)
  const sessionTasks = useTaskStore((s) =>
    activeSessionId ? (s.tasks[activeSessionId] ?? EMPTY_TASKS) : EMPTY_TASKS,
  )

  useEffect(() => {
    if (!activeSessionId) return
    void sessionsApi.getSessionTasks(activeSessionId).then((tasks) => {
      useTaskStore.getState().setTasks(activeSessionId, tasks)
    })
  }, [activeSessionId])

  return (
    <aside className="flex min-h-0 flex-col bg-[hsl(var(--card))] p-3 text-xs">
      <WorkspaceFilesPanel
        sessionId={activeSessionId}
        className="min-h-0 flex-1"
        treeContainerClassName="min-h-0 flex-1 overflow-y-auto"
        allowDelete
      />
      {activeSession ? (
        <div className="mt-3 border-t pt-3">
          <SessionDetailTrigger onClick={() => setHistoryOpen((v) => !v)} />
          {historyOpen ? <SessionDetail session={activeSession} /> : null}
        </div>
      ) : null}
      {activeSessionId ? (
        <div className="mt-3 border-t pt-3">
          <p className="mb-1 font-medium">后台任务 ({backgroundTasks.length})</p>
          <ul className="max-h-24 overflow-auto">
            {backgroundTasks.map((t) => (
              <li key={t.id} className="truncate font-mono">
                {t.status} {t.command?.slice(0, 40)}
              </li>
            ))}
          </ul>
          <p className="mb-1 mt-2 font-medium">任务树 ({sessionTasks.length})</p>
          <button type="button" className="underline" onClick={() => void refetch()}>
            刷新后台任务
          </button>
        </div>
      ) : null}
    </aside>
  )
}
