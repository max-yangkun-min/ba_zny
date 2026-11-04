import { scheduledTasksApi, type ScheduledTaskData, type ScheduledTaskSummaryData } from "@/agent"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { Button } from "@blade-hq/ui/composites/button"
import { useScheduledTaskList } from "./use-scheduled-task-list"
import { describeCron, formatDateTime } from "./schedule-utils"
import { TaskRuns } from "./TaskRuns"

const RUN_NAMES: Record<string, string> = {
  running: "正在执行",
  completed: "已完成",
  failed: "处理失败",
  interrupted: "已中断",
  skipped: "已跳过",
}

const STATE_NAMES: Record<string, string> = {
  active: "已安排",
  paused: "已停止",
  expired: "已到期",
  deleted: "已删除，历史保留",
}

export function TasksView({
  onCreate,
  onEdit,
}: { onCreate: () => void; onEdit: (task: ScheduledTaskSummaryData) => void }) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const { tasksQuery, toggleMutation, renewMutation, deleteMutation, confirmDeleteId, setConfirmDeleteId } =
    useScheduledTaskList()
  return (
    <div className="min-h-0 flex-1 overflow-auto p-5">
      <Button
        type="button"
        onClick={onCreate}
        className="mb-4 rounded-md bg-primary px-3 py-2 text-sm text-primary-foreground"
      >
        新建定时任务
      </Button>
      {tasksQuery.isLoading ? <p>加载任务中…</p> : null}
      {tasksQuery.isError ? <p>任务加载失败，请稍后重试。</p> : null}
      {tasksQuery.data?.length === 0 ? (
        <p className="text-sm text-muted-foreground">还没有任务，告诉助手想安排什么工作即可。</p>
      ) : null}
      <div className="space-y-3">
        {tasksQuery.data?.map((task) => {
          const editable = task.state === "active" || task.state === "paused"
          return (
            <article key={task.id} className="rounded-lg border border-border bg-card">
              <div className="flex flex-wrap items-start justify-between gap-3 p-4">
                <button
                  type="button"
                  onClick={() => setExpanded(expanded === task.id ? null : task.id)}
                  aria-expanded={expanded === task.id}
                  className="min-w-40 flex-1 text-left"
                >
                  <h2 className="break-words text-sm font-semibold">{task.title}</h2>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {STATE_NAMES[task.state]} · {describeCron(task.cron)} · {task.timezone}
                  </p>
                  {task.last_run_status ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      最近结果：{RUN_NAMES[task.last_run_status] ?? task.last_run_status}
                    </p>
                  ) : null}
                  <p className="mt-1 text-xs text-muted-foreground">
                    下次执行：{formatDateTime(task.next_run_at, task.timezone)} · 自动停止：
                    {task.expires_at ? formatDateTime(task.expires_at, task.timezone) : "长期有效"}
                  </p>
                </button>
                <div className="flex flex-wrap gap-2 text-xs">
                  {editable ? (
                    <Button
                      type="button"
                      className="rounded-md border border-border px-2 py-1 hover:bg-accent"
                      onClick={() => onEdit(task)}
                    >
                      修改
                    </Button>
                  ) : null}
                  {editable ? (
                    <Button
                      type="button"
                      className="rounded-md border border-border px-2 py-1 hover:bg-accent"
                      disabled={toggleMutation.isPending}
                      onClick={() => toggleMutation.mutate(task)}
                    >
                      {task.enabled ? "停止触发" : "恢复"}
                    </Button>
                  ) : null}
                  {task.state === "expired" ? (
                    <Button
                      type="button"
                      className="rounded-md border border-border px-2 py-1 hover:bg-accent"
                      disabled={renewMutation.isPending}
                      onClick={() => renewMutation.mutate(task.id)}
                    >
                      续开七天
                    </Button>
                  ) : null}
                  {!task.deleted ? (
                    <Button
                      type="button"
                      className="rounded-md border border-border px-2 py-1 hover:bg-accent"
                      disabled={deleteMutation.isPending}
                      onClick={() => setConfirmDeleteId(task.id)}
                    >
                      删除
                    </Button>
                  ) : null}
                </div>
              </div>
              {confirmDeleteId === task.id ? (
                <div className="border-t border-border p-4 text-sm">
                  <p className="mb-2">停止后续触发并删除任务？正在执行的工作继续，历史保留。</p>
                  <Button
                    type="button"
                    className="rounded-md border border-border px-2 py-1 hover:bg-accent"
                    disabled={deleteMutation.isPending}
                    onClick={() => deleteMutation.mutate(task.id)}
                  >
                    确认删除
                  </Button>
                  <Button type="button" onClick={() => setConfirmDeleteId(null)} className="ml-2">
                    取消
                  </Button>
                </div>
              ) : null}
              {expanded === task.id ? (
                <div className="border-t border-border p-4">
                  <ExpandedTaskDetails taskId={task.id} />
                </div>
              ) : null}
            </article>
          )
        })}
      </div>
    </div>
  )
}

function ExpandedTaskDetails({ taskId }: { taskId: string }) {
  const task = useQuery({
    queryKey: ["scheduled-tasks", taskId],
    queryFn: () => scheduledTasksApi.getScheduledTask(taskId),
  })
  if (task.isLoading) return <p>加载任务详情中…</p>
  if (task.isError || !task.data) return <p>任务详情加载失败，请稍后重试。</p>
  return <TaskDetails task={task.data} />
}

export function TaskDetails({
  task,
  initialRunId,
}: { task: ScheduledTaskData; initialRunId?: string | null }) {
  return (
    <div className="space-y-4 text-sm">
      <p className="text-xs text-muted-foreground">
        {STATE_NAMES[task.state]} · {describeCron(task.cron)} · {task.timezone}
        <br />
        下次执行：{formatDateTime(task.next_run_at, task.timezone)} · 自动停止：
        {task.expires_at ? formatDateTime(task.expires_at, task.timezone) : "长期有效"}
      </p>
      {task.description ? <p className="whitespace-pre-wrap">{task.description}</p> : null}
      <div>
        <div className="mb-1 font-medium">{task.script ? "发现情况后要做的事" : "到点要做的事"}</div>
        <p className="whitespace-pre-wrap text-muted-foreground">{task.prompt}</p>
      </div>
      {task.script ? (
        <details className="rounded-md border border-border p-3">
          <summary className="cursor-pointer">查看脚本</summary>
          <pre className="mt-3 overflow-auto whitespace-pre-wrap break-words text-xs">{task.script}</pre>
          <p className="mt-2 text-xs text-muted-foreground">
            工作目录：{task.workdir} · 时间规则：{task.cron}
          </p>
        </details>
      ) : (
        <p className="text-muted-foreground">此任务到点直接交给助手执行。</p>
      )}
      <TaskRuns taskId={task.id} timezone={task.timezone} initialRunId={initialRunId} />
    </div>
  )
}
