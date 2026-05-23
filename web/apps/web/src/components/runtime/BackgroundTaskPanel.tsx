import { sessionsApi, useBackgroundStore } from "@blade-hq/agent-kit/react"
import { useQuery } from "@tanstack/react-query"
import { Loader2, SquareTerminal } from "lucide-react"
import { StatusBadge } from "../common/StatusBadge"

const EMPTY_TASKS: Array<{
  id: string
  command: string
  status: "running" | "done" | "failed"
  exit_code?: number | null
  elapsed_seconds: number
  output_lines_count?: number
  output?: string
}> = []

export function BackgroundTaskPanel({ sessionId }: { sessionId: string }) {
  const tasks = useBackgroundStore((s) => s.tasks[sessionId] ?? EMPTY_TASKS)
  const selectedTaskId = useBackgroundStore((s) => s.selectedTaskId[sessionId] ?? null)
  const setTasks = useBackgroundStore((s) => s.setTasks)
  const upsertTask = useBackgroundStore((s) => s.upsertTask)
  const selectTask = useBackgroundStore((s) => s.selectTask)
  const { isLoading: loading, error: fetchError } = useQuery({
    queryKey: ["background-tasks", sessionId],
    queryFn: ({ signal }) =>
      sessionsApi.listBackgroundTasks(sessionId, { signal }).then((items) => {
        setTasks(sessionId, items)
        return items
      }),
  })

  const activeTask = tasks.find((task) => task.id === selectedTaskId) ?? tasks[0] ?? null
  const activeTaskId = activeTask?.id ?? null

  useQuery({
    queryKey: ["background-task-detail", sessionId, activeTaskId],
    queryFn: ({ signal }) =>
      sessionsApi.getBackgroundTask(sessionId, activeTaskId!, 100, { signal }).then((task) => {
        upsertTask(sessionId, task)
        return task
      }),
    enabled: activeTaskId != null,
  })

  if (loading && tasks.length === 0) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <Loader2 size={16} className="animate-spin" />
      </div>
    )
  }

  if (tasks.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-sm text-[hsl(var(--muted-foreground))]">
        <p>{fetchError ? `加载失败: ${fetchError.message}` : "暂无后台任务"}</p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-[hsl(var(--border))] px-3 py-2">
        <div className="flex items-center gap-2 text-xs uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
          <SquareTerminal size={12} />
          <span>后台任务</span>
        </div>
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-[160px_minmax(0,1fr)]">
        <div className="overflow-y-auto border-r border-[hsl(var(--border))] p-2">
          <div className="flex flex-col gap-1">
            {tasks.map((task) => (
              <button
                key={task.id}
                type="button"
                onClick={() => selectTask(sessionId, task.id)}
                className={`rounded-lg border px-2 py-2 text-left transition-colors ${
                  activeTask?.id === task.id
                    ? "border-[hsl(var(--ring))] bg-[hsl(var(--accent))]"
                    : "border-transparent hover:border-[hsl(var(--border))] hover:bg-[hsl(var(--accent))]"
                }`}
              >
                <div className="text-xs font-medium text-[hsl(var(--foreground))]">{task.id}</div>
                <div className="mt-1">
                  <StatusBadge status={task.status} />
                </div>
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 overflow-y-auto px-3 py-3">
          {activeTask && (
            <div className="space-y-3">
              <div>
                <div className="text-xs uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                  命令
                </div>
                <pre className="mt-1 overflow-x-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-xs text-[hsl(var(--foreground))]">
                  {activeTask.command}
                </pre>
              </div>
              <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                <StatusBadge status={activeTask.status} />
                <span>耗时：{activeTask.elapsed_seconds}s</span>
                {activeTask.status === "running" && (
                  <button
                    type="button"
                    onClick={async () => {
                      const result = await sessionsApi.stopBackgroundTask(sessionId, activeTask.id)
                      if (result.task) {
                        upsertTask(sessionId, result.task)
                      }
                    }}
                    className="rounded-md border border-[hsl(var(--border))] px-2 py-1 text-[hsl(var(--foreground))] transition-colors hover:border-[hsl(var(--ring))]"
                  >
                    停止
                  </button>
                )}
              </div>
              <div>
                <div className="text-xs uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                  输出
                </div>
                <pre className="mt-1 min-h-48 overflow-x-auto whitespace-pre-wrap rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-xs text-[hsl(var(--foreground))]">
                  {activeTask.output || "暂无输出"}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
