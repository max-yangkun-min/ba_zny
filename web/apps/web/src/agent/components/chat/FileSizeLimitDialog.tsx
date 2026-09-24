import { X } from "lucide-react"
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { ATTACHMENT_SIZE_LIMIT_BYTES, formatFileSize, type OversizedFileInfo } from "../../lib/attachment-upload"

interface Props {
  open: boolean
  onOpenChange: (open: boolean) => void
  files: OversizedFileInfo[]
  limitBytes?: number
}

export function FileSizeLimitDialog({
  open,
  onOpenChange,
  files,
  limitBytes = ATTACHMENT_SIZE_LIMIT_BYTES,
}: Props) {
  if (!open || files.length === 0) {
    return null
  }

  const limitText = formatFileSize(limitBytes)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className="w-full max-w-lg gap-0 p-0">
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
          <div>
            <DialogTitle className="text-sm font-semibold text-[hsl(var(--foreground))]">
              附件超过大小限制
            </DialogTitle>
            <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
              单个附件最大支持 {limitText}。以下文件未加入附件列表。
            </p>
          </div>
          <DialogClose
            title="关闭"
            className="flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          >
            <X size={14} />
          </DialogClose>
        </div>
        <div className="max-h-[min(50vh,24rem)] overflow-auto px-4 py-3">
          <div className="flex flex-col gap-2">
            {files.map((file) => (
              <div
                key={`${file.name}:${file.size}`}
                className="flex items-center justify-between gap-3 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--accent))] px-3 py-2"
              >
                <span className="min-w-0 truncate text-sm text-[hsl(var(--foreground))]">
                  {file.name}
                </span>
                <span className="shrink-0 text-xs text-[hsl(var(--muted-foreground))]">
                  {formatFileSize(file.size)}
                </span>
              </div>
            ))}
          </div>
        </div>
        <div className="flex justify-end border-t border-[hsl(var(--border))] px-4 py-3">
          <button
            type="button"
            onClick={() => onOpenChange(false)}
            className="rounded-md bg-[hsl(var(--primary))] px-4 py-1.5 text-xs font-semibold text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
          >
            确定
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
