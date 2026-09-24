import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@blade-hq/ui/composites/alert-dialog"
import { Loader2, Trash2 } from "lucide-react"
import type { ReactNode } from "react"

/**
 * 侧栏删除确认的共同外观：删除进行中不能关（Esc、取消都不生效），确认按钮显示进度。
 * 删的是草稿会话还是整个项目由调用方给文案。
 */
function SidebarDeleteDialog({
  open,
  pending,
  title,
  description,
  extra,
  confirmLabel,
  onClose,
  onConfirm,
}: {
  open: boolean
  pending: boolean
  title: ReactNode
  description: ReactNode
  extra?: ReactNode
  confirmLabel: string
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !pending) onClose()
      }}
    >
      <AlertDialogContent
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault()
        }}
        className="block w-[calc(100%_-_2rem)] rounded-[12px] border border-border bg-background p-6 text-foreground shadow-[var(--swf-shadow-overlay)] ring-0 focus:outline-none data-[size=default]:max-w-md data-[size=default]:sm:max-w-md"
      >
        <AlertDialogTitle className="text-lg font-semibold text-foreground">{title}</AlertDialogTitle>
        <AlertDialogDescription className="mt-3 text-sm leading-6 text-muted-foreground text-wrap">
          {description}
        </AlertDialogDescription>
        {extra}
        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            disabled={pending}
            onClick={onClose}
            className="inline-flex h-9 items-center rounded-[8px] border border-border px-4 text-sm font-semibold hover:bg-accent disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={onConfirm}
            className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-destructive px-4 text-sm font-semibold text-destructive-foreground disabled:opacity-50"
          >
            {pending ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
            {pending ? "删除中" : confirmLabel}
          </button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function DeleteDraftDialog({
  draftTitle,
  open,
  pending,
  onClose,
  onConfirm,
}: {
  draftTitle: string
  open: boolean
  pending: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <SidebarDeleteDialog
      open={open}
      pending={pending}
      title={`删除草稿“${draftTitle}”？`}
      description="草稿和它的全部文件会一起删除，无法恢复。想留着的话，先把它保存成项目。"
      confirmLabel="删除草稿"
      onClose={onClose}
      onConfirm={onConfirm}
    />
  )
}

export function DeleteProjectDialog({
  project,
  pending,
  onClose,
  onConfirm,
}: {
  project: { name: string; workspace_path?: string } | null
  pending: boolean
  onClose: () => void
  onConfirm: () => void
}) {
  return (
    <SidebarDeleteDialog
      open={project !== null}
      pending={pending}
      title={`删除项目“${project?.name ?? ""}”？`}
      description="删除后会移除项目记录、关联对话和看板任务。工作目录中的文件会原样保留。"
      extra={
        project?.workspace_path ? (
          <div className="mt-4 rounded-[12px] border border-[hsl(var(--swf-success)/0.3)] bg-[hsl(var(--swf-success-soft))] p-3 text-xs leading-5 text-[hsl(var(--swf-success))]">
            保留工作目录：
            <span className="ml-1 break-all font-mono">{project.workspace_path}</span>
          </div>
        ) : null
      }
      confirmLabel="删除项目"
      onClose={onClose}
      onConfirm={onConfirm}
    />
  )
}
