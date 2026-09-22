import { BellRing } from "lucide-react"

/** Shared by the SDK, built-in chat and developer message view. */
export function BackgroundWakeNotice() {
  return (
    <div
      data-background-wakeup
      className="my-3 flex items-start gap-2 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.35)] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]"
    >
      <BellRing size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
      <div>
        <p className="font-medium">后台任务已结束</p>
        <p className="mt-0.5">助手已自动继续处理结果</p>
      </div>
    </div>
  )
}
