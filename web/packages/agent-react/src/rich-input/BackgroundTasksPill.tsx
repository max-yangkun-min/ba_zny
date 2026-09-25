import { ChevronDown, EyeOff, FileText, Square, Terminal } from "lucide-react"
import { useMemo, useState } from "react"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import type { BackgroundTask } from "@blade-hq/agent-client/internal"
import { sendToSession } from "../chat/runtime/actions"
import { useSessionHandle } from "../chat/runtime/session-source"
import { useBladeClient } from "../context"
import { cn } from "../lib/utils"
import { backgroundTaskDismissals, useDismissedBackgroundTasks } from "../chat/runtime/background-task-dismissals"
import { useBackgroundTaskList } from "./services"
import {
  ATTENTION_STATUSES,
  STOPPABLE_STATUSES,
  entryLabel,
  formatStartedAt,
  splitTasks,
  statusClass,
  statusLabel,
} from "./lib/background-tasks-view"

const NO_TASKS: BackgroundTask[] = []

function TaskCard({
  task,
  onOpenLog,
  onStop,
  onDismiss,
}: {
  task: BackgroundTask
  onOpenLog: () => void
  onStop: () => void
  onDismiss: (() => void) | null
}) {
  return (
    <div className="rounded-lg border border-[hsl(var(--border))] p-2">
      {/*
        用户读到的第一样东西必须是"这个任务在干什么"。任务 ID 是给我们排查用的，
        对财务法务这类用户没有意义，所以退到最后一行的浅灰里，不占标题位。
      */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 break-words text-[hsl(var(--foreground))]">
          {task.description || task.command}
        </div>
        <span
          className={cn(
            "shrink-0 rounded-full border px-1.5 py-0.5 text-[10px]",
            statusClass(task.status),
          )}
        >
          {statusLabel(task.status)}
        </span>
      </div>
      {task.status === "lost" ? (
        <div className="mt-1 text-[11px] text-[hsl(var(--swf-warning))]">平台重启后跟丢了，程序可能仍在运行</div>
      ) : null}
      <div className="mt-1 flex items-center gap-1.5 text-[10px] text-[hsl(var(--muted-foreground))]/60">
        <span>{formatStartedAt(task.started_at)}</span>
        <span className="truncate font-mono">{task.id}</span>
      </div>
      <div className="mt-2 flex items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenLog}
          className="inline-flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 text-[11px] hover:bg-[hsl(var(--accent))]"
        >
          <FileText size={12} />
          日志
        </button>
        {STOPPABLE_STATUSES.has(task.status) ? (
          <button
            type="button"
            onClick={onStop}
            className="inline-flex h-6 items-center gap-1 rounded-[6px] border border-[hsl(var(--swf-danger)/0.35)] px-2 text-[11px] text-[hsl(var(--swf-danger))] hover:bg-[hsl(var(--swf-danger-soft))]"
          >
            <Square size={10} />
            停止
          </button>
        ) : null}
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[hsl(var(--border))] px-2 text-[11px] hover:bg-[hsl(var(--accent))]"
          >
            <EyeOff size={12} />
            隐藏
          </button>
        ) : null}
      </div>
    </div>
  )
}

export function BackgroundTasksPill({ sessionId }: { sessionId: string }) {
  const client = useBladeClient()
  const session = useSessionHandle(sessionId)
  const { data: tasks = NO_TASKS } = useBackgroundTaskList(sessionId)
  const dismissed = useDismissedBackgroundTasks(sessionId)
  const [open, setOpen] = useState(false)
  //`null` 表示还没手动切换过，跟随默认：主区空了就不该再折一层。
  const [historyOverride, setHistoryOverride] = useState<boolean | null>(null)
  const [logTask, setLogTask] = useState<{
    id: string
    title: string
    output: string
    loading: boolean
    error: string | null
  } | null>(null)
  // 关闭时只收起弹窗，不清空 logTask——退场动画播放期间内容需要保持可见，
  // 不能在动画播完之前就变空。
  const [logDialogOpen, setLogDialogOpen] = useState(false)

  const { activeTasks, historyTasks, runningCount, attentionCount } = useMemo(
    () => splitTasks(tasks, dismissed),
    [tasks, dismissed],
  )

  if (tasks.length === 0) return null

  const summary = entryLabel(runningCount, attentionCount, historyTasks.length)
  // 主区空的时候，折叠历史只剩下"多点一次"的摩擦，没有任何东西需要被它让位。
  const historyOpen = historyOverride ?? activeTasks.length === 0

  const closePanel = () => {
    setOpen(false)
    setHistoryOverride(null)
  }

  const hideTask = (taskId: string) => {
    backgroundTaskDismissals.dismiss(sessionId, taskId)
    // 隐藏最后一条异常会让主区变空，而"主区空就铺开历史"的默认会立刻把这条
    // 重新亮出来——用户点了隐藏却什么也没消失。用户的明确动作要压过默认。
    setHistoryOverride(false)
  }

  const openTaskLog = async (task: BackgroundTask) => {
    const title = `${task.id} ${task.description || task.command || "后台任务"}`
    setLogTask({ id: task.id, title, output: "", loading: true, error: null })
    setLogDialogOpen(true)
    try {
      const detail = await client.sessions.getBackgroundTask(sessionId, task.id, 300)
      setLogTask({
        id: task.id,
        title,
        output: detail.output || "暂无输出",
        loading: false,
        error: null,
      })
    } catch {
      setLogTask({
        id: task.id,
        title,
        output: "",
        loading: false,
        // 跟丢或过期的任务，控制目录可能已经被回收，报错串对用户没有意义。
        error: "日志已无法读取，可能已被清理",
      })
    }
  }

  const requestStopTask = (task: BackgroundTask) => {
    const name = `${task.id}（${task.description || task.command || "后台任务"}）`
    if (session) {
      void sendToSession(session, `请先向我二次确认，然后帮我停止后台任务 ${name}。`, "executing")
    }
    closePanel()
  }

  return (
    <>
      <Dialog
        open={logDialogOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setLogDialogOpen(false)
        }}
      >
        <DialogContent
          showCloseButton={false}
          className="flex max-h-[82vh] w-full max-w-3xl flex-col gap-0 overflow-hidden p-0"
        >
          <div className="flex items-center justify-between gap-3 border-b border-[hsl(var(--border))] px-4 py-3">
            <div className="min-w-0">
              <DialogTitle className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                {logTask?.title}
              </DialogTitle>
              <div className="text-xs text-[hsl(var(--muted-foreground))]">后台任务日志</div>
            </div>
            <button
              type="button"
              onClick={() => setLogDialogOpen(false)}
              className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
            >
              关闭
            </button>
          </div>
          <pre className="min-h-64 flex-1 overflow-auto whitespace-pre-wrap p-4 font-mono text-xs leading-5 text-[hsl(var(--foreground))]">
            {logTask?.loading ? "加载中..." : logTask?.error || logTask?.output}
          </pre>
        </DialogContent>
      </Dialog>
      {/*
        输入框里的常驻入口：只在有后台任务时出现，全程灰色不抢主对话的注意力。
        鼠标移上来展开、移开收起（面板是本容器的子元素，指针移到面板上不算移开）；
        触屏没有 hover，点图标切换。
      */}
      <div
        className="relative flex justify-start"
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={closePanel}
      >
        <button
          type="button"
          onClick={() => (open ? closePanel() : setOpen(true))}
          aria-label={summary}
          title={summary}
          className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          <Terminal size={16} />
          {/*
            数字只给运行中——它回答的是"现在还有几个在占资源"，历史堆进去就成了噪音。
            没有运行中但有异常时不能什么都不显示，否则失败会被静悄悄咽掉：
            用一个不带数字的琥珀圆点提示"有东西要看一眼"。
          */}
          {runningCount > 0 ? (
            <span className="absolute right-1 top-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-[hsl(var(--muted))] px-1 text-[9px] font-medium leading-none text-[hsl(var(--muted-foreground))]">
              {runningCount}
            </span>
          ) : attentionCount > 0 ? (
            <span
              data-attention-dot="true"
              className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[hsl(var(--swf-warning))]"
            />
          ) : null}
        </button>
        {open ? (
          // before 那层透明桥接盖住浮层和按钮之间 mb-2 的空隙：没有它，鼠标从按钮
          // 移向浮层会先穿过一段"两者都不在"的空白，onMouseLeave 立刻收起浮层，
          // 里面的日志/停止按钮根本点不到。
          <div className="absolute bottom-full left-0 z-40 mb-2 w-[min(24rem,calc(100vw-2rem))] rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-2 text-xs text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)] before:absolute before:inset-x-0 before:top-full before:h-2 before:content-['']">
            <div className="max-h-72 space-y-2 overflow-y-auto">
              {activeTasks.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  onOpenLog={() => void openTaskLog(task)}
                  onStop={() => requestStopTask(task)}
                  onDismiss={
                    ATTENTION_STATUSES.has(task.status) ? () => hideTask(task.id) : null
                  }
                />
              ))}
              {historyTasks.length > 0 ? (
                <div
                  className={cn(
                    activeTasks.length > 0 && "border-t border-[hsl(var(--border))] pt-2",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setHistoryOverride(!historyOpen)}
                    aria-expanded={historyOpen}
                    className="flex w-full items-center gap-1 px-1 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
                  >
                    <ChevronDown
                      size={12}
                      className={cn("transition-transform", historyOpen ? "" : "-rotate-90")}
                    />
                    历史后台任务（{historyTasks.length}）
                  </button>
                  {historyOpen ? (
                    <div className="mt-2 space-y-2">
                      {historyTasks.map((task) => (
                        <TaskCard
                          key={task.id}
                          task={task}
                          onOpenLog={() => void openTaskLog(task)}
                          onStop={() => requestStopTask(task)}
                          onDismiss={null}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    </>
  )
}
