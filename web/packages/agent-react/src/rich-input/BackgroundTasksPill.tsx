import { ChevronDown, EyeOff, FileText, Square, Terminal } from "lucide-react"
import { useMemo, useState } from "react"
import { BackgroundLogDialog } from "../chat/RelatedWork"
import type { BackgroundTask } from "@blade-hq/agent-client/internal"
import { sendToSession } from "../chat/runtime/actions"
import { useSessionHandle } from "../chat/runtime/session-source"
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
  const session = useSessionHandle(sessionId)
  const { data: tasks = NO_TASKS } = useBackgroundTaskList(sessionId)
  const dismissed = useDismissedBackgroundTasks(sessionId)
  const [open, setOpen] = useState(false)
  const [historyOverride, setHistoryOverride] = useState<boolean | null>(null)
  const [logTask, setLogTask] = useState<BackgroundTask | null>(null)

  const { activeTasks, historyTasks, runningCount, attentionCount } = useMemo(
    () => splitTasks(tasks, dismissed),
    [tasks, dismissed],
  )

  if (tasks.length === 0) return null

  const summary = entryLabel(runningCount, attentionCount, historyTasks.length)
  const historyOpen = historyOverride ?? activeTasks.length === 0

  const closePanel = () => {
    setOpen(false)
    setHistoryOverride(null)
  }

  const hideTask = (taskId: string) => {
    backgroundTaskDismissals.dismiss(sessionId, taskId)
    setHistoryOverride(false)
  }

  const openTaskLog = setLogTask

  const requestStopTask = (task: BackgroundTask) => {
    const name = `${task.id}（${task.description || task.command || "后台任务"}）`
    if (session) {
      void sendToSession(session, `请先向我二次确认，然后帮我停止后台任务 ${name}。`, "executing")
    }
    closePanel()
  }

  return (
    <>
      {logTask && (
        <BackgroundLogDialog key={logTask.id} sessionId={sessionId} taskId={logTask.id}
          title={logTask.description || "后台任务日志"} onClose={() => setLogTask(null)} />
      )}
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
