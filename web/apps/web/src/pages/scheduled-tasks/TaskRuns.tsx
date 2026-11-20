import { scheduledTasksApi, type ScheduledTaskRunData } from "@/agent"
import { ChatView } from "@/agent/chat-host/ChatView"
import { useQuery } from "@tanstack/react-query"
import { useState } from "react"
import { formatDateTime } from "./schedule-utils"

const RUN_NAMES: Record<string, string> = {
  completed: "已完成",
  failed: "处理失败",
  running: "正在执行",
  interrupted: "已中断",
  skipped: "已跳过",
}

function pollRunningRuns(query: { state: { data?: ScheduledTaskRunData[] } }) {
  return query.state.data?.some((run) => run.status === "running") ? 10_000 : false
}

export function TaskRuns({
  taskId,
  timezone,
  initialRunId,
}: { taskId: string; timezone: string; initialRunId?: string | null }) {
  const [selected, setSelected] = useState<string | null>(initialRunId ?? null)
  const [offset, setOffset] = useState(0)
  const runs = useQuery({
    queryKey: ["scheduled-tasks", taskId, "runs", offset],
    queryFn: () => scheduledTasksApi.listScheduledTaskRuns(taskId, offset),
    refetchInterval: offset === 0 ? 10_000 : pollRunningRuns,
  })
  const linkedRun = useQuery({
    queryKey: ["scheduled-tasks", taskId, "run", initialRunId],
    queryFn: () => scheduledTasksApi.listScheduledTaskRuns(taskId, 0, initialRunId!),
    enabled: !!initialRunId,
    refetchInterval: pollRunningRuns,
  })
  const otherRun = useQuery({
    queryKey: ["scheduled-tasks", taskId, "run", selected],
    queryFn: () => scheduledTasksApi.listScheduledTaskRuns(taskId, 0, selected!),
    enabled: !!selected && selected !== initialRunId,
    refetchInterval: pollRunningRuns,
  })
  const selectedRun = selected === initialRunId ? linkedRun : otherRun
  const displayedRuns = runs.data ?? []
  const linked = linkedRun.data?.[0]
  const visibleRuns = linked && !displayedRuns.some((run) => run.id === linked.id)
    ? [linked, ...displayedRuns]
    : displayedRuns
  if (runs.isLoading) return <p>加载执行记录中…</p>
  if (runs.isError) return <p>执行记录加载失败，请稍后重试。</p>
  return (
    <section className="space-y-3">
      <h3 className="font-medium">历次执行</h3>
      {runs.data?.length === 0 ? <p className="text-muted-foreground">暂无执行记录。</p> : null}
      {visibleRuns.map((summary: ScheduledTaskRunData) => {
        const run = selected === summary.id && selectedRun.data?.[0]
          ? selectedRun.data[0]
          : summary
        return (
        <article key={run.id} className="rounded-md border border-border">
          <button
            type="button"
            onClick={() => setSelected(selected === run.id ? null : run.id)}
            aria-expanded={selected === run.id}
            className="w-full p-3 text-left"
          >
            <div className="flex flex-wrap justify-between gap-2">
              <span>{formatDateTime(run.triggered_at, timezone)}</span>
              <span>{RUN_NAMES[run.status] ?? run.status}</span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {run.awakened
                ? "已触发助手处理"
                : run.status === "running"
                  ? "正在检查"
                  : run.session_id
                    ? "旧任务执行记录"
                    : "无需助手处理"}
            </p>
          </button>
          {selected === run.id ? (
            <div className="space-y-3 border-t border-border p-3">
              {selectedRun.isLoading ? <p>加载执行详情中…</p> : null}
              {selectedRun.isError ? <p>执行详情加载失败，请稍后重试。</p> : null}
              {run.script_error !== null || run.exit_code !== null ? (
                <p className="text-xs">
                  脚本结果：{run.script_error ?? `退出码 ${run.exit_code}`}
                </p>
              ) : null}
              {run.error ? <p className="text-sm text-destructive">处理结果：{run.error}</p> : null}
              {run.script_output ? (
                <details>
                  <summary className="cursor-pointer text-xs">查看原始输出</summary>
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-xs">
                    {run.script_output}
                  </pre>
                </details>
              ) : null}
              {run.session_id ? (
                <div className="flex h-[32rem] min-h-0 flex-col rounded-md border border-border">
                  <ChatView sessionId={run.session_id} canShareSession={false} canCreateBoardTask={false} />
                </div>
              ) : null}
            </div>
          ) : null}
        </article>
        )
      })}
      <div className="flex justify-between gap-2 text-sm">
        <button type="button" disabled={offset === 0 || runs.isFetching} onClick={() => setOffset(offset - 10)}>较新记录</button>
        <button type="button" disabled={(runs.data?.length ?? 0) < 10 || runs.isFetching} onClick={() => setOffset(offset + 10)}>更早记录</button>
      </div>
    </section>
  )
}
