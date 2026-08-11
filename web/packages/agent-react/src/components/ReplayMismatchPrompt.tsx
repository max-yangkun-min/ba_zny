import type { ReplayMismatch } from "../hooks/use-replay"
import { cn } from "../lib/utils"

export interface ReplayMismatchPromptProps {
  /** 来自 useReplay().mismatch；为 null 时不渲染。 */
  mismatch: ReplayMismatch | null
  className?: string
}

/** 回放中输入和录制内容对不上时的选择卡：按录制继续，还是从这里真跑。 */
export function ReplayMismatchPrompt({ mismatch, className }: ReplayMismatchPromptProps) {
  if (!mismatch) return null

  return (
    <div
      className={cn(
        "mx-auto my-3 max-w-3xl rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-sm",
        className,
      )}
    >
      <div className="font-medium text-[hsl(var(--foreground))]">
        这句话和之前录制的不一样
      </div>
      <dl className="mt-2 space-y-1 text-xs text-[hsl(var(--muted-foreground))]">
        <div className="flex gap-2">
          <dt className="shrink-0">录制的是</dt>
          <dd className="min-w-0 break-words text-[hsl(var(--foreground))]">
            {mismatch.expectedMessage || "（空）"}
          </dd>
        </div>
        <div className="flex gap-2">
          <dt className="shrink-0">你输入的</dt>
          <dd className="min-w-0 break-words text-[hsl(var(--foreground))]">
            {mismatch.actualMessage || "（空）"}
          </dd>
        </div>
      </dl>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => mismatch.resolve("keep_replay")}
          className="h-8 rounded-md bg-[hsl(var(--primary))] px-3 text-xs font-medium text-[hsl(var(--primary-foreground))] transition-opacity hover:opacity-90"
        >
          按录制内容继续
        </button>
        <button
          type="button"
          onClick={() => mismatch.resolve("continue_replay")}
          className="h-8 rounded-md border border-[hsl(var(--border))] px-3 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
        >
          从这里开始真的运行
        </button>
      </div>
    </div>
  )
}
