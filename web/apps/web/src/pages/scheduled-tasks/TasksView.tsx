import type { ScheduledTaskData } from "@/agent"
import { useIsMobile } from "@/hooks/use-is-mobile"
import { useIsTouchDevice } from "@/hooks/use-is-touch-device"
import { Button } from "@blade-hq/ui/composites/button"
import { Switch } from "@blade-hq/ui/composites/switch"
import { ChevronDown, ChevronUp, Loader2, Pencil, PlayCircle, Plus, Square, Trash2 } from "lucide-react"
import { Fragment, useState } from "react"
import { describeCron, formatDateTime } from "./schedule-utils"
import { StatusLine } from "./StatusLine"
import { TaskRuns } from "./TaskRuns"
import { useScheduledTaskList } from "./use-scheduled-task-list"

export function TasksView({
  onCreate,
  onEdit,
}: {
  onCreate: () => void
  onEdit: (task: ScheduledTaskData) => void
}) {
  const isMobile = useIsMobile()
  // 操作列本来就占一列宽度，触屏上没有悬停就直接常显
  const isTouch = useIsTouchDevice()
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null)
  const { tasksQuery, toggleMutation, deleteMutation, confirmDeleteId, setConfirmDeleteId } =
    useScheduledTaskList()
  const tasks = tasksQuery.data ?? []

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
        <div>
          <div className="text-sm font-semibold">全部任务</div>
          <div className="mt-1 text-xs text-muted-foreground">
            管理每个自动运行计划的启用状态和下次触发时间。
          </div>
        </div>
        <Button
          type="button"
          onClick={onCreate}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
        >
          <Plus size={12} />
          新建定时任务
        </Button>
      </div>

      {tasksQuery.isLoading ? (
        <StatusLine icon={<Loader2 className="h-3 w-3 animate-spin" />} text="加载任务中..." />
      ) : null}
      {tasksQuery.isError ? <StatusLine text="任务加载失败，请稍后重试。" tone="error" /> : null}
      {!tasksQuery.isLoading && tasks.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">
          还没有定时任务。
        </div>
      ) : null}

      {tasks.length > 0 ? (
        <div className="overflow-auto">
          {/* 手机宽度下五列挤不下，会被压成一字一行：单元格不换行，在卡片里横向滚动 */}
          <table className={`w-full text-sm ${isMobile ? "whitespace-nowrap" : ""}`}>
            <thead className="sticky top-0 bg-card text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-5 py-3 text-left font-medium">任务</th>
                <th className="px-4 py-3 text-left font-medium">周期</th>
                <th className="px-4 py-3 text-left font-medium">下次触发</th>
                <th className="px-4 py-3 text-left font-medium">状态</th>
                <th className="px-5 py-3 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((task) => {
                const isConfirming = confirmDeleteId === task.id
                return (
                  <Fragment key={task.id}>
                    <tr
                      className="group border-b border-border last:border-b-0 hover:bg-[hsl(var(--accent))/0.35]"
                    >
                      {isConfirming ? (
                        <td colSpan={5} className="bg-[hsl(var(--swf-danger-soft))] px-5 py-3">
                          <div className="flex items-center gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-sm text-foreground">
                                确认删除「{task.title}」？
                              </div>
                              <div className="truncate text-[11px] text-muted-foreground">
                                删除后会同时移除运行记录。
                              </div>
                            </div>
                            <Button
                              type="button"
                              onClick={() => deleteMutation.mutate(task.id)}
                              disabled={deleteMutation.isPending}
                              className="shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-50 bg-[hsl(var(--swf-danger))] text-[hsl(var(--swf-on-semantic))] transition-colors duration-[120ms] ease-out hover:opacity-90"
                            >
                              确认删除
                            </Button>
                            <Button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent"
                            >
                              取消
                            </Button>
                          </div>
                        </td>
                      ) : (
                        <>
                          <td className="max-w-md px-5 py-4">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedTaskId(expandedTaskId === task.id ? null : task.id)
                              }
                              className="flex min-w-0 items-center gap-2 text-left"
                            >
                              {expandedTaskId === task.id ? (
                                <ChevronUp
                                  size={14}
                                  className="shrink-0 text-muted-foreground"
                                />
                              ) : (
                                <ChevronDown
                                  size={14}
                                  className="shrink-0 text-muted-foreground"
                                />
                              )}
                              <span className="min-w-0">
                                <span className="block truncate font-medium text-foreground">
                                  {task.title}
                                </span>
                                <span className="mt-1 block truncate text-xs text-muted-foreground">
                                  {task.timezone}
                                </span>
                              </span>
                            </button>
                          </td>
                          <td className="px-4 py-4 text-foreground">
                            {describeCron(task.cron)}
                          </td>
                          <td className="px-4 py-4 text-muted-foreground">
                            {formatDateTime(task.next_run_at)}
                          </td>
                          <td className="px-4 py-4">
                            <Switch
                              checked={task.enabled}
                              disabled={toggleMutation.isPending}
                              onCheckedChange={() => toggleMutation.mutate(task)}
                              className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-60 ${
                                task.enabled
                                  ? "bg-primary"
                                  : "bg-muted"
                              }`}
                              thumbClassName={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${
                                task.enabled ? "translate-x-5" : "translate-x-0.5"
                              }`}
                            />
                          </td>
                          <td className="px-5 py-4">
                            <div
                              className={`flex items-center justify-end gap-1 ${
                                isTouch ? "" : "opacity-0 transition-opacity group-hover:opacity-100"
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => onEdit(task)}
                                className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                                aria-label={`编辑 ${task.title}`}
                                title="编辑"
                              >
                                <Pencil size={14} />
                              </button>
                              <button
                                type="button"
                                onClick={() => toggleMutation.mutate(task)}
                                disabled={toggleMutation.isPending}
                                className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                                aria-label={task.enabled ? `停止 ${task.title}` : `启动 ${task.title}`}
                                title={task.enabled ? "停止" : "启动"}
                              >
                                {task.enabled ? <Square size={14} /> : <PlayCircle size={14} />}
                              </button>
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(task.id)}
                                className="rounded-md p-1.5 text-muted-foreground hover:bg-accent hover:text-[hsl(var(--swf-danger))]"
                                aria-label={`删除 ${task.title}`}
                                title="删除"
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </td>
                        </>
                      )}
                    </tr>
                    {expandedTaskId === task.id && !isConfirming ? (
                      <tr className="border-b border-border">
                        <td colSpan={5} className="bg-[hsl(var(--muted))/0.18] px-5 py-4">
                          <TaskRuns taskId={task.id} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  )
}
