import type { ReactNode } from "react"
import { cn } from "../../lib/utils"
import type { TokenPressureLevel } from "../../hooks/use-token-pressure"

interface ProgressCircleProps {
  percentage: number
  level: TokenPressureLevel
  size?: number
  strokeWidth?: number
  detail?: ReactNode
  className?: string
}

const LEVEL_STYLES: Record<
  TokenPressureLevel,
  {
    strokeClass: string
    textClass: string
    trackClass: string
  }
> = {
  normal: {
    strokeClass: "stroke-slate-400",
    textClass: "text-[hsl(var(--muted-foreground))]",
    trackClass: "stroke-slate-500/20",
  },
  warn: {
    strokeClass: "stroke-[hsl(var(--swf-warning))]",
    textClass: "text-[hsl(var(--swf-warning))]",
    trackClass: "stroke-[hsl(var(--swf-warning)/0.2)]",
  },
  critical: {
    strokeClass: "stroke-[hsl(var(--swf-danger))]",
    textClass: "text-[hsl(var(--swf-danger))]",
    trackClass: "stroke-[hsl(var(--swf-danger)/0.2)]",
  },
}

export function ProgressCircle({
  percentage,
  level,
  size = 16,
  strokeWidth = 2,
  detail,
  className,
}: ProgressCircleProps) {
  const clamped = Math.min(100, Math.max(0, percentage))
  const radius = (size - strokeWidth) / 2
  const circumference = 2 * Math.PI * radius
  const dashOffset = circumference * (1 - clamped / 100)
  const styles = LEVEL_STYLES[level]

  return (
    <div className={cn("group/context relative inline-flex", className)}>
      <button
        type="button"
        aria-label={`上下文已使用 ${Math.round(clamped)}%`}
        className="relative inline-flex cursor-help items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--ring))] focus-visible:ring-offset-2 focus-visible:ring-offset-[hsl(var(--background))]"
      >
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            className={styles.trackClass}
          />
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={dashOffset}
            className={cn(styles.strokeClass, "transition-[stroke-dashoffset] duration-300")}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
          />
        </svg>
      </button>
      {detail ? (
        <div className="absolute bottom-full left-0 z-40 hidden w-64 max-w-[min(20rem,calc(100vw-2rem))] pb-2 group-hover/context:block group-focus-within/context:block">
          <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-3 py-2 text-[11px] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]">
            {detail}
          </div>
        </div>
      ) : null}
    </div>
  )
}
