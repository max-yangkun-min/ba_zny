import { Check, FileText, Square, Terminal } from "lucide-react"
import { useMemo, useState } from "react"
import { getBackgroundTask } from "../../api/sessions"
import { useBackgroundTasks } from "../../hooks/use-background-tasks"
import { cn } from "../../lib/utils"
import { getSocket } from "../../sockets/socket-state"
import { useBackgroundStore } from "../../stores/background-store"

const FAILED_STATES = new Set(["failed", "timeout", "lost"])
const EMPTY_IDS: string[] = []

function formatStartedAt(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return "启动时间未知"
  }
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value * 1000))
}

function statusLabel(status: string) {
  if (status === "running") return "运行中"
  if (status === "failed") return "失败"
  if (status === "cancelled") return "已停止"
  if (status === "done" || status === "succeeded") return "已结束"
  return status || "未知"
}

function statusClass(status: string) {
  if (status === "failed") return "border-rose-500/35 bg-rose-500/10 text-rose-500"
  return "border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 text-[hsl(var(--muted-foreground))]"
}

export function BackgroundTasksPill({ sessionId }: { sessionId: string }) {
  const { data: tasks } = useBackgroundTasks(sessionId)
  const dismissed = useBackgroundStore((s) => s.dismissedTaskIds[sessionId] ?? EMPTY_IDS)
  const dismissTask = useBackgroundStore((s) => s.dismissTask)
  const [open, setOpen] = useState(false)
  const [logTask, setLogTask] = useState<{
    id: string
    title: string
    output: string
    loading: boolean
    error: string | null
  } | null>(null)

  const visibleTasks = useMemo(
    () => tasks.filter((task) => !dismissed.includes(task.id)),
    [tasks, dismissed],
  )

  if (visibleTasks.length === 0) return null

  const runningCount = visibleTasks.filter((task) => task.status === "running").length

  const openTaskLog = async (task: (typeof tasks)[number]) => {
    const title = `${task.id} ${task.description || task.command || "后台任务"}`
    setLogTask({ id: task.id, title, output: "", loading: true, error: null })
    try {
      const detail = await getBackgroundTask(sessionId, task.id, 300)
      setLogTask({
        id: task.id,
        title,
        output: detail.output || "暂无输出",
        loading: false,
        error: null,
      })
    } catch (error) {
      setLogTask({
        id: task.id,
        title,
        output: "",
        loading: false,
        error: error instanceof Error ? error.message : "日志加载失败",
      })
    }
  }

  const requestStopTask = (task: (typeof tasks)[number]) => {
    const name = `${task.id}（${task.description || task.command || "后台任务"}）`
    getSocket().send(
      sessionId,
      `请先向我二次确认，然后帮我停止后台任务 ${name}。`,
      "executing",
    )
    setOpen(false)
  }

  return (
    <>
      {logTask ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
          onClick={(event) => {
            if (event.target === event.currentTarget) setLogTask(null)
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") setLogTask(null)
          }}
          role="presentation"
          tabIndex={-1}
        >
          <div className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl">
            <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-4 py-3">
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                  {logTask.title}
                </div>
                <div className="text-xs text-[hsl(var(--muted-foreground))]">后台任务日志</div>
              </div>
              <button
                type="button"
                onClick={() => setLogTask(null)}
                className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
              >
                关闭
              </button>
            </div>
            <pre className="min-h-64 flex-1 overflow-auto whitespace-pre-wrap p-4 font-mono text-xs leading-5 text-[hsl(var(--foreground))]">
              {logTask.loading ? "加载中..." : logTask.error || logTask.output}
            </pre>
          </div>
        </div>
      ) : null}
      {/*
        输入框里的常驻入口：只在有后台任务时出现，全程灰色不抢主对话的注意力。
        鼠标移上来展开、移开收起（面板是本容器的子元素，指针移到面板上不算移开）；
        触屏没有 hover，点图标切换。
      */}
      <div
        className="relative flex justify-start"
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
      >
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-label={`后台任务 ${visibleTasks.length} 个${runningCount > 0 ? `，运行中 ${runningCount} 个` : ""}`}
          title={`后台任务 ${visibleTasks.length} 个${runningCount > 0 ? `，运行中 ${runningCount} 个` : ""}`}
          className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <Terminal size={16} />
          <span className="absolute right-1 top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[hsl(var(--muted))] px-1 text-[9px] font-medium leading-none text-[hsl(var(--muted-foreground))]">
            {visibleTasks.length}
          </span>
        </button>
        {open ? (
          // before 那层透明桥接盖住浮层和按钮之间 mb-2 的空隙：没有它，鼠标从按钮
          // 移向浮层会先穿过一段"两者都不在"的空白，onMouseLeave 立刻收起浮层，
          // 里面的日志/停止按钮根本点不到。
          <div className="absolute bottom-full left-0 z-40 mb-2 w-[min(24rem,calc(100vw-2rem))] rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-2 text-xs text-[hsl(var(--popover-foreground))] shadow-xl before:absolute before:inset-x-0 before:top-full before:h-2 before:content-['']">
            <div className="max-h-72 space-y-2 overflow-y-auto">
              {visibleTasks.map((task) => (
                <div key={task.id} className="rounded-lg border border-[hsl(var(--border))] p-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold">{task.id}</span>
                        <span className={cn("rounded-full border px-1.5 py-0.5 text-[10px]", statusClass(task.status))}>
                          {statusLabel(task.status)}
                        </span>
                      </div>
                      <div className="mt-1 break-words text-[hsl(var(--foreground))]">
                        {task.description || task.command}
                      </div>
                      <div className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                        {formatStartedAt(task.started_at)}
                      </div>
                    </div>
                  </div>
                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void openTaskLog(task)}
                      className="inline-flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 text-[11px] hover:bg-[hsl(var(--accent))]"
                    >
                      <FileText size={11} />
                      日志
                    </button>
                    {task.status === "running" ? (
                      <button
                        type="button"
                        onClick={() => requestStopTask(task)}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-rose-500/35 px-2 text-[11px] text-rose-500 hover:bg-rose-500/10"
                      >
                        <Square size={10} />
                        停止
                      </button>
                    ) : FAILED_STATES.has(task.status) ? (
                      <button
                        type="button"
                        onClick={() => dismissTask(sessionId, task.id)}
                        className="inline-flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 text-[11px] hover:bg-[hsl(var(--accent))]"
                      >
                        <Check size={11} />
                        知道了
                      </button>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </>
  )
}
