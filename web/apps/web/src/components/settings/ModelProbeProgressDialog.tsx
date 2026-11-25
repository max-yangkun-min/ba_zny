import type { ProbeRun } from "@/agent"
import { Button } from "@blade-hq/ui/components/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"

export function ModelProbeProgressDialog({ run, error, onRetry, onClose }: {
  run: ProbeRun | undefined
  error?: string | null
  onRetry?: () => void
  onClose?: () => void
}) {
  if (error) {
    return (
      <Dialog open onOpenChange={(open) => { if (!open) onClose?.() }}>
        <DialogContent showCloseButton={false}>
          <DialogTitle>无法获取检测结果</DialogTitle>
          <DialogDescription role="alert">{error}</DialogDescription>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>关闭</Button>
            <Button type="button" onClick={onRetry} disabled={!onRetry}>重试查询</Button>
          </div>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog open>
      <DialogContent
        showCloseButton={false}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        className="block max-w-lg gap-0 rounded-2xl border-0 bg-popover p-6 text-popover-foreground shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <DialogTitle className="text-lg font-bold text-popover-foreground">正在检测模型能力</DialogTitle>
          <span className="font-mono text-xs text-muted-foreground">
            {run ? `${run.current_step} / ${run.total_steps}` : "准备中"}
          </span>
        </div>
        <DialogDescription className="mt-2 text-sm text-muted-foreground">
          {run?.current_title || "正在准备检测…"}
        </DialogDescription>
        <div className="mt-5 h-2 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full bg-primary transition-[width] duration-300"
            style={{
              width: run ? `${Math.max(4, (run.current_step / run.total_steps) * 100)}%` : "4%",
            }}
          />
        </div>
        <p className="mt-4 rounded-xl bg-swf-warning-soft p-3 text-sm leading-5 text-swf-warning">
          将使用当前管理员可用凭据执行 9 项检测，可能产生少量费用。检测不会修改任何配置。
        </p>
      </DialogContent>
    </Dialog>
  )
}
