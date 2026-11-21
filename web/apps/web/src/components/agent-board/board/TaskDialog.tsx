import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@blade-hq/ui/composites/alert-dialog"
import { ArrowLeft, Loader2, X } from "lucide-react"
import { useState } from "react"
import { type BoardProject, displayTaskText, getProjectDisplayName } from "./board-model"
import { TaskActivity } from "./TaskActivity"
import { TaskAside } from "./TaskAside"
import type { TaskDialogController } from "./use-task-dialog"

export function TaskDialog({
  dialog,
  project,
  isConversationBoard,
  isRouteTaskDetail,
  currentUserId,
}: {
  dialog: TaskDialogController
  project: BoardProject | null
  isConversationBoard: boolean
  isRouteTaskDetail: boolean
  currentUserId?: string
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
        <div className="agent-board-task-error border-t border-border px-7 py-2 text-xs text-[hsl(var(--swf-danger))]">{displayTaskText(dialog.actionError)}</div>
      ) : null}

      <TaskDialogFooter
        key={activeTaskCurrent?.id ?? "new"}
        dialog={dialog}
        projectOwner={!!currentUserId && project?.user_id === currentUserId}
        currentUserId={currentUserId}
      />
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

function TaskDialogFooter({
  dialog, projectOwner, currentUserId,
}: {
  dialog: TaskDialogController
  projectOwner: boolean
  currentUserId?: string
}) {
  const { dialogState, activeTaskCurrent, isSubmitting, closeTaskDetail, changes } = dialog
  const [confirmation, setConfirmation] = useState<"cleanup" | "delete" | null>(null)
  if (activeTaskCurrent) {
    const { status, origin_owner_user_id, assignee_user_id } = activeTaskCurrent
    const awaitingExecution = status === "running" || activeTaskCurrent.runtime_state === "queued"
    const canArchive = status === "ended" && !awaitingExecution &&
      ((!origin_owner_user_id && !assignee_user_id) ||
        origin_owner_user_id === currentUserId || assignee_user_id === currentUserId)
    const canCleanup = projectOwner && !!activeTaskCurrent.workspace_cleanup_url
    const canDelete = projectOwner && !awaitingExecution
    if (!canArchive && !canCleanup && !canDelete) return null
    const cleanup = confirmation === "cleanup"
    const actionClass = "rounded-[8px] border border-border px-3 py-2 text-xs hover:bg-muted disabled:opacity-60"
    return (
      <div className="agent-board-task-footer flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border px-7 py-4">
        {canArchive && (
          <button type="button" className={actionClass} disabled={isSubmitting} onClick={() => void dialog.handleArchive()}>
            归档
          </button>
        )}
        {canCleanup && (
          <button type="button" className={actionClass} disabled={isSubmitting} onClick={() => setConfirmation("cleanup")}>
            清理工作目录
          </button>
        )}
        {canDelete && (
          <button type="button" className={actionClass} disabled={isSubmitting} onClick={() => setConfirmation("delete")}>
            删除任务
          </button>
        )}
        <AlertDialog open={confirmation !== null} onOpenChange={(open) => { if (!open) setConfirmation(null) }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{cleanup ? "清理工作目录？" : "删除任务？"}</AlertDialogTitle>
              <AlertDialogDescription>
                {cleanup
                  ? "清理后，目录里未提交的改动将永久丢失。请先保存需要的文件。"
                  : "如果工作目录有未提交的改动，任务会先归档，并保留目录供你检查。"}
                {changes.directory && <span className="mt-2 block break-all">{changes.directory}</span>}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction disabled={isSubmitting} onClick={() => {
                if (confirmation) void dialog.handleCleanup(confirmation)
              }}>
                {cleanup ? "确认清理" : "确认删除"}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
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
