import type { ReplaySpeed } from "@blade-hq/agent-client/internal"
import { ChevronDown, ChevronUp, Play } from "lucide-react"
import { useState } from "react"
import { cn } from "../lib/utils"

const SPEED_OPTIONS: ReplaySpeed[] = [1, 2, 5]

export interface ReplayBarProps {
  /** 非回放会话传 false 时整条不渲染。 */
  isReplay: boolean
  speed: ReplaySpeed
  onSpeedChange: (speed: ReplaySpeed) => void
  onExit: () => void
  /** 传 useReplay().canControl。只读身份下仍然显示"在回放"，但操作按钮禁用。 */
  canControl?: boolean
  className?: string
}

/** 回放会话的顶部状态条：说明当前在回放、切换倍速、随时退出回放。 */
export function ReplayBar({
  isReplay,
  speed,
  onSpeedChange,
  onExit,
  canControl = true,
  className,
}: ReplayBarProps) {
  const [expanded, setExpanded] = useState(true)
  if (!isReplay) return null

  return (
    <div
      part="replay-bar"
      className={cn(
        "blade-chat-replay-bar flex flex-wrap items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 px-3 text-[11px]",
        expanded ? "py-2" : "py-0.5",
        className,
      )}
    >
      {expanded ? (
        <>
          <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[hsl(var(--foreground))]">
            <Play size={12} />
            回放模式
          </span>
          <span className="min-w-0 text-[hsl(var(--muted-foreground))]">
            正在重现之前的对话
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1.5">
            <div className="flex items-center gap-0.5 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-0.5">
              {SPEED_OPTIONS.map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => onSpeedChange(option)}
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
              onClick={onExit}
              disabled={!canControl}
              className={cn(
                "h-6 rounded-md border border-[hsl(var(--border))] px-2 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
                !canControl && "cursor-not-allowed opacity-50 hover:bg-transparent",
              )}
            >
              退出回放
            </button>
          </div>
        </>
      ) : null}
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
        className={cn(
          "inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 font-medium text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]",
          !expanded && "ml-auto",
        )}
      >
        {expanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        {expanded ? "收起回放控制" : "展开回放控制"}
      </button>
    </div>
  )
}
