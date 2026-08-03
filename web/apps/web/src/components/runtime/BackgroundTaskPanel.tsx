import { sessionsApi, useBackgroundStore, useBackgroundTasks } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Loader2, SquareTerminal } from "lucide-react"
import { StatusBadge } from "../common/StatusBadge"

const RUNNING_STATUSES = new Set(["starting", "running", "cancelling"])

export function BackgroundTaskPanel({ sessionId }: { sessionId: string }) {
  const queryClient = useQueryClient()
  const { data: tasks, loading, error: fetchError } = useBackgroundTasks(sessionId)
  const selectedTaskId = useBackgroundStore((s) => s.selectedTaskId[sessionId] ?? null)
  const selectTask = useBackgroundStore((s) => s.selectTask)

  const activeTask = tasks.find((task) => task.id === selectedTaskId) ?? tasks[0] ?? null
  const activeTaskId = activeTask?.id ?? null

  // Detail (with output) is its own query rather than being merged back into
  // the list cache — one server-owned cache per endpoint, no local mirroring.
  const { data: activeDetail } = useQuery({
    queryKey: ["background-task-detail", sessionId, activeTaskId],
    queryFn: ({ signal }) =>
      sessionsApi.getBackgroundTask(sessionId, activeTaskId!, 100, { signal }),
    enabled: activeTaskId != null,
  })

  const stopTask = useMutation({
    mutationFn: (taskId: string) => sessionsApi.stopBackgroundTask(sessionId, taskId),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["background-tasks", sessionId] })
      void queryClient.invalidateQueries({
        queryKey: ["background-task-detail", sessionId, activeTaskId],
      })
    },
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

  const detail = activeDetail?.id === activeTaskId ? activeDetail : null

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
              <div className="flex flex-wrap items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                <StatusBadge status={activeTask.status} />
                {activeTask.failure_reason && <span>原因：{activeTask.failure_reason}</span>}
                {activeTask.status === "lost" && <span>进程可能仍在运行</span>}
                <span>耗时：{activeTask.elapsed_seconds}s</span>
                {RUNNING_STATUSES.has(activeTask.status) && (
                  <button
                    type="button"
                    disabled={stopTask.isPending}
                    onClick={() => stopTask.mutate(activeTask.id)}
                    className="rounded-md border border-[hsl(var(--border))] px-2 py-1 text-[hsl(var(--foreground))] transition-colors hover:border-[hsl(var(--ring))] disabled:opacity-50"
                  >
                    {stopTask.isPending ? "停止中" : "停止"}
                  </button>
                )}
                {/* Stop can legitimately fail; saying so beats silently pretending it worked. */}
                {stopTask.data && stopTask.data.ok === false && (
                  <span className="text-[hsl(var(--destructive))]">{stopTask.data.message}</span>
                )}
              </div>
              <div>
                <div className="text-xs uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
                  输出
                </div>
                <pre className="mt-1 min-h-48 overflow-x-auto whitespace-pre-wrap rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-xs text-[hsl(var(--foreground))]">
                  {detail?.output || "暂无输出"}
                </pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
