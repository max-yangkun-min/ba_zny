import { cn } from "../../lib/utils"
import { useSessionStore } from "../../stores/session-store"
import { Play } from "lucide-react"
import { REPLAY_SPEED_OPTIONS, useSessionReplay } from "../../hooks/use-session-replay"

/**
 * 回放会话的状态条：说明"现在是在重现之前的对话"，并给出倍速和退出。
 *
 * 没有它的话，带方案的回放会话（软件工厂、Solution 会话都走 BladeCoaLayout）
 * 看起来和普通对话一模一样——既不知道自己在回放，也退不出来。
 *
 * SDK 侧的同名组件是 `@blade-hq/agent-react` 的 `ReplayBar`；状态判定共用
 * 同一套规则，见 use-session-replay.ts 的说明。
 */
export function SessionReplayBar({
  sessionId,
  className,
}: { sessionId: string; className?: string }) {
  const session = useSessionStore((state) => state.sessions.find((item) => item.id === sessionId))
  const { isReplay, canControl, speed, setSpeed, exitToAutonomous } = useSessionReplay(
    session ?? null,
  )

  if (!isReplay) return null

  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-3 py-2 text-[11px]",
        className,
      )}
    >
      <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[hsl(var(--foreground))]">
        <Play size={12} />
        回放模式
      </span>
      <span className="min-w-0 text-[hsl(var(--muted-foreground))]">
        正在重现之前的对话
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <div className="flex items-center gap-0.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-0.5">
          {REPLAY_SPEED_OPTIONS.map((option) => (
            <button
              key={option}
              type="button"
              onClick={() => void setSpeed(option)}
              aria-pressed={speed === option}
              disabled={!canControl}
              className={cn(
                "h-5 rounded px-1.5 font-medium transition-colors",
                speed === option
                  ? "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
                !canControl && "cursor-not-allowed opacity-50",
              )}
            >
              {option}x
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void exitToAutonomous()}
          disabled={!canControl}
          className={cn(
            "h-6 rounded-md border border-[hsl(var(--border))] px-2 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
            !canControl && "cursor-not-allowed opacity-50 hover:bg-transparent",
          )}
        >
          退出回放
        </button>
      </div>
    </div>
  )
}
