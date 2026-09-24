import { scheduledTasksApi, type ScheduledTaskRunData } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { Loader2 } from "lucide-react"
import { useLocation } from "wouter"
import { formatDateTime } from "./schedule-utils"

export function TaskRuns({ taskId }: { taskId: string }) {
  const [, navigate] = useLocation()
  const runsQuery = useQuery({
    queryKey: ["scheduled-tasks", taskId, "runs"],
    queryFn: () => scheduledTasksApi.listScheduledTaskRuns(taskId),
  })
  const runs = runsQuery.data ?? []

  if (runsQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3 w-3 animate-spin" />
        加载运行记录中...
      </div>
    )
  }
  if (runsQuery.isError) {
    return <div className="text-xs text-[hsl(var(--swf-danger))]">运行记录加载失败，请稍后重试。</div>
  }
  if (runs.length === 0) {
    return <div className="text-xs text-muted-foreground">暂无运行记录。</div>
  }

  return (
    <div className="overflow-hidden rounded-lg border border-border bg-card">
      <table className="w-full text-xs">
        <thead className="bg-[hsl(var(--muted))/0.3] text-muted-foreground">
          <tr>
            <th className="px-3 py-2 text-left font-medium">状态</th>
            <th className="px-3 py-2 text-left font-medium">触发时间</th>
            <th className="px-3 py-2 text-left font-medium">结束时间</th>
            <th className="px-3 py-2 text-left font-medium">会话</th>
          </tr>
        </thead>
        <tbody>
          {runs.map((run: ScheduledTaskRunData) => (
            <tr
              key={run.id}
              className="border-t border-border hover:bg-[hsl(var(--accent))/0.35]"
            >
              <td className="px-3 py-2">
                <RunStatus status={run.status} />
              </td>
              <td className="px-3 py-2 text-muted-foreground">
                {formatDateTime(run.triggered_at)}
              </td>
              <td className="px-3 py-2 text-muted-foreground">
                {formatDateTime(run.finished_at)}
              </td>
              <td className="px-3 py-2">
                {run.session_id ? (
                  <button
                    type="button"
                    onClick={() => navigate(`/chat/${run.session_id}`)}
                    className="text-primary hover:underline"
                  >
                    打开会话
                  </button>
                ) : (
                  <span className="text-muted-foreground">—</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function RunStatus({ status }: { status: string }) {
  const tone =
    status === "completed"
      ? "bg-[hsl(var(--swf-success-soft))] text-[hsl(var(--swf-success))]"
      : status === "failed"
        ? "bg-[hsl(var(--swf-danger-soft))] text-[hsl(var(--swf-danger))]"
        : status === "running"
          ? "bg-muted text-muted-foreground"
          : "bg-muted text-muted-foreground"
  return <span className={`rounded-full px-2 py-0.5 ${tone}`}>{status}</span>
}
