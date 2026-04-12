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
  low: {
    strokeClass: "stroke-emerald-400",
    textClass: "text-emerald-300",
    trackClass: "stroke-emerald-500/20",
  },
  medium: {
    strokeClass: "stroke-amber-400",
    textClass: "text-amber-300",
    trackClass: "stroke-amber-500/20",
  },
  high: {
    strokeClass: "stroke-rose-400",
    textClass: "text-rose-300",
    trackClass: "stroke-rose-500/20",
  },
  unknown: {
    strokeClass: "stroke-slate-400",
    textClass: "text-slate-300",
    trackClass: "stroke-slate-500/20",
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
    <div className={cn("group relative inline-flex", className)}>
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
        <div className="pointer-events-none absolute bottom-full left-1/2 z-20 mb-2 hidden w-64 max-w-[min(20rem,calc(100vw-2rem))] -translate-x-1/2 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-[11px] text-slate-100 shadow-xl group-hover:block group-focus-within:block">
          {detail}
        </div>
      ) : null}
    </div>
  )
}
