import type { ProbeRun } from "@/agent"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@blade-hq/ui/composites/dialog"

/**
 * 自动检测进行中的进度弹窗。检测跑完（或失败）之前不能关：Esc 和点外都拦住，
 * 结束后由 ModelProbeReport 卸载它。
 */
export function ModelProbeProgressDialog({ run }: { run: ProbeRun | undefined }) {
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
