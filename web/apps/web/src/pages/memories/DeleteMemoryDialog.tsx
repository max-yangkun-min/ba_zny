import type { Memory } from "@/agent"
import { Button } from "@blade-hq/ui/composites/button"
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@blade-hq/ui/composites/alert-dialog"
import { Loader2, Trash2 } from "lucide-react"

export type PendingMemoryDelete =
  | { kind: "single"; memory: Memory }
  | { kind: "batch"; count: number }

export function DeleteMemoryDialog({
  pendingDelete,
  deletePending,
  onDismiss,
  onConfirm,
}: {
  pendingDelete: PendingMemoryDelete | null
  deletePending: boolean
  onDismiss: () => void
  onConfirm: () => void
}) {
  return (
    <AlertDialog
      open={pendingDelete !== null}
      onOpenChange={(open) => {
        if (!open && !deletePending) onDismiss()
      }}
    >
      <AlertDialogContent
        // 沿用迁移前的遮罩（更深、轻微模糊）。
        overlayClassName="bg-black/35 backdrop-blur-[1px] supports-backdrop-filter:backdrop-blur-[1px]"
        onEscapeKeyDown={(event) => {
          if (deletePending) event.preventDefault()
        }}
        className="block max-h-[calc(100vh-2rem)] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto rounded-[12px] border border-border bg-background p-6 text-foreground shadow-[var(--swf-shadow-overlay)] ring-0 focus:outline-none data-[size=default]:max-w-md data-[size=default]:sm:max-w-md"
      >
        <AlertDialogTitle className="text-lg font-semibold text-foreground">
          {pendingDelete?.kind === "batch"
            ? `删除选中的 ${pendingDelete.count} 条记忆？`
            : "删除这条记忆？"}
        </AlertDialogTitle>
        <AlertDialogDescription className="mt-3 text-sm leading-6 text-wrap text-muted-foreground md:text-wrap">
          删除后无法恢复，智能体也不会再参考它。只是暂时不想让它生效的话，用「停用」。
        </AlertDialogDescription>
        {pendingDelete?.kind === "single" && (
          <p className="mt-4 max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-muted px-3 py-2 text-sm leading-6 text-foreground">
            {pendingDelete.memory.content}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <AlertDialogCancel
            variant="ghost"
            disabled={deletePending}
            className="h-9 rounded-[8px] border-border px-4 text-sm font-semibold hover:bg-accent disabled:opacity-50 dark:hover:bg-accent"
          >
            取消
          </AlertDialogCancel>
          {/* 确认不用 AlertDialogAction：它会立刻关弹窗，这里要等删除成功后再关。 */}
          <Button
            type="button"
            disabled={deletePending}
            onClick={onConfirm}
            className="inline-flex h-9 items-center gap-1.5 rounded-[8px] bg-[hsl(var(--swf-danger))] px-4 text-sm font-semibold text-[hsl(var(--swf-on-semantic))] transition hover:opacity-90 disabled:opacity-50"
          >
            {deletePending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            {deletePending ? "删除中" : "删除"}
          </Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  )
}
