import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { ArrowLeft, CircleCheck, Loader2, X } from "lucide-react"
import { type BoardProject, getProjectDisplayName } from "./board-model"
import { TaskActivity } from "./TaskActivity"
import { TaskAside } from "./TaskAside"
import type { TaskDialogController } from "./use-task-dialog"

/**
 * 任务详情 / 新建。路由详情（/tasks/:id）是页内整块布局；其余场景是模态弹窗，
 * Esc 和点遮罩等同于右上角关闭。
 */
export function TaskDialog({
  dialog,
  project,
  isConversationBoard,
  isRouteTaskDetail,
}: {
  dialog: TaskDialogController
  project: BoardProject | null
  isConversationBoard: boolean
  isRouteTaskDetail: boolean
}) {
  const { dialogState, activeTaskCurrent, closeTaskDetail } = dialog
  if (!dialogState) return null

  const taskLabel = activeTaskCurrent ? `#${activeTaskCurrent.id}` : "新建"
  const body = (
    <>
      <div className="agent-board-task-dialog-header flex h-12 shrink-0 items-center gap-2 border-b border-border px-7">
        {isRouteTaskDetail ? (
          <button
            type="button"
            className="mr-1 inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[8px] px-2 text-xs font-medium text-muted-foreground transition hover:bg-muted hover:text-foreground"
            onClick={closeTaskDetail}
            title="返回任务进度"
          >
            <ArrowLeft size={16} />
            返回任务进度
          </button>
        ) : null}
        <span className="truncate text-xs text-muted-foreground">
          {getProjectDisplayName(project)}
        </span>
        <span className="text-muted-foreground">/</span>
        <span className="font-mono text-xs text-muted-foreground">{taskLabel}</span>
        <div className="flex-1" />
        {!isRouteTaskDetail ? (
          <button
            type="button"
            className="grid h-8 w-8 place-items-center rounded-[8px] text-muted-foreground transition hover:bg-muted hover:text-foreground"
            onClick={closeTaskDetail}
            title="关闭"
          >
            <X size={18} />
          </button>
        ) : null}
      </div>

      <div className="agent-board-task-dialog-body flex min-h-0 flex-1">
        <TaskActivity dialog={dialog} />
        <TaskAside dialog={dialog} isConversationBoard={isConversationBoard} />
      </div>

      {dialog.actionError ? (
        <div className="agent-board-task-error border-t border-border px-7 py-2 text-xs text-[hsl(var(--swf-danger))]">{dialog.actionError}</div>
      ) : null}

      <TaskDialogFooter dialog={dialog} />
    </>
  )

  if (isRouteTaskDetail) {
    return (
      <div data-mobile-panel="task-dialog" className="flex h-full min-h-0 bg-card">
        <div className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-card">{body}</div>
      </div>
    )
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) closeTaskDetail() }}>
      <DialogContent
        showCloseButton={false}
        aria-describedby={undefined}
        data-mobile-panel="task-dialog"
        className="agent-board-task-dialog flex h-[min(780px,calc(100vh-64px))] w-full max-w-[min(1240px,calc(100%-3rem))] flex-col gap-0 overflow-hidden rounded-[16px] border border-border bg-card p-0 shadow-[var(--swf-shadow-overlay)]"
      >
        <DialogTitle className="sr-only">
          {dialogState.mode === "create" ? "新建任务" : `任务 ${taskLabel}`}
        </DialogTitle>
        {body}
      </DialogContent>
    </Dialog>
  )
}

function TaskDialogFooter({ dialog }: { dialog: TaskDialogController }) {
  const { dialogState, activeTaskCurrent, isUpdatePending, isSubmitting, closeTaskDetail } = dialog
  if (
    dialogState?.mode === "edit" &&
    activeTaskCurrent?.assignee_type === "agent" &&
    activeTaskCurrent.status === "review"
  ) {
    return (
      <div className="agent-board-task-footer flex shrink-0 items-center justify-between border-t border-border px-7 py-4">
        <span className="text-xs text-muted-foreground">
          请检查交付结果；确认后任务将进入已完成。
        </span>
        <button
          type="button"
          className="inline-flex items-center gap-1.5 rounded-[8px] bg-[hsl(var(--swf-success))] px-4 py-2 text-xs font-semibold text-[hsl(var(--swf-on-semantic))] transition-colors duration-[120ms] ease-out hover:bg-[hsl(var(--swf-success)/0.85)] disabled:cursor-not-allowed disabled:opacity-60"
          disabled={isUpdatePending}
          onClick={() => void dialog.handleAcceptTask()}
        >
          {isUpdatePending ? (
            <Loader2 size={14} className="animate-spin" />
          ) : (
            <CircleCheck size={14} />
          )}
          确认完成
        </button>
      </div>
    )
  }
  if (dialogState?.mode !== "create") return null
  return (
    <div className="agent-board-task-footer flex shrink-0 items-center justify-between border-t border-border px-7 py-4">
      <span />
      <div className="flex items-center gap-2">
        <button
          type="button"
          className="rounded-[8px] border border-border px-3 py-2 text-xs text-foreground hover:bg-muted"
          onClick={closeTaskDetail}
        >
          取消
        </button>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded-[8px] bg-primary px-3 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-60"
          disabled={isSubmitting}
          onClick={() => void dialog.handleSubmit()}
        >
          {isSubmitting ? <Loader2 size={12} className="animate-spin" /> : null}
          保存
        </button>
      </div>
    </div>
  )
}
