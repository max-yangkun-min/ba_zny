import { apiFetch } from "@blade-hq/agent-kit/client"
import { useBackgroundTasks, useSession } from "@blade-hq/agent-kit/react"
import { useEffect, useState } from "react"

export function InspectorColumn() {
  const { activeSessionId, activeSession } = useSession()
  const { data: backgroundTasks, refetch } = useBackgroundTasks(activeSessionId)
  const [workspaceItems, setWorkspaceItems] = useState<string[]>([])

  useEffect(() => {
    if (!activeSessionId) {
      setWorkspaceItems([])
      return
    }
    void apiFetch<Array<{ path?: string; name?: string }>>(`/api/sessions/${activeSessionId}/ls/.`)
      .then((data) => {
        setWorkspaceItems(data.map((item) => item.path ?? item.name ?? ""))
      })
      .catch(() => setWorkspaceItems([]))
  }, [activeSessionId])

  return (
    <aside className="flex min-h-0 flex-col gap-4 bg-[hsl(var(--card))] p-3 text-xs">
      <section>
        <h2 className="mb-2 font-medium">Active session</h2>
        {activeSession ? (
          <dl className="space-y-1 text-[hsl(var(--muted-foreground))]">
            <div>
              <dt className="font-medium text-[hsl(var(--foreground))]">Intent</dt>
              <dd>{activeSession.intent || "Untitled"}</dd>
            </div>
            <div>
              <dt className="font-medium text-[hsl(var(--foreground))]">Status</dt>
              <dd>{activeSession.status}</dd>
            </div>
          </dl>
        ) : (
          <p className="text-[hsl(var(--muted-foreground))]">No session selected.</p>
        )}
      </section>

      <section>
        <div className="mb-2 flex items-center">
          <h2 className="font-medium">Background tasks</h2>
          <button
            type="button"
            className="ml-auto underline disabled:opacity-50"
            disabled={!activeSessionId}
            onClick={() => void refetch()}
          >
            Refresh
          </button>
        </div>
        <ul className="max-h-32 overflow-auto text-[hsl(var(--muted-foreground))]">
          {backgroundTasks.map((task) => (
            <li key={task.id} className="truncate font-mono">
              {task.status} {task.command?.slice(0, 48)}
            </li>
          ))}
        </ul>
      </section>

      <section className="min-h-0">
        <h2 className="mb-2 font-medium">Workspace files</h2>
        <ul className="max-h-64 overflow-auto text-[hsl(var(--muted-foreground))]">
          {workspaceItems.map((item) => (
            <li key={item} className="truncate font-mono">
              {item}
            </li>
          ))}
        </ul>
      </section>
    </aside>
  )
}
