import { Check, Circle, Loader2, RefreshCcw, X } from "lucide-react"
import { forwardRef } from "react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import type { StepInfo } from "../types"

const STATUS_COLORS: Record<TaskGroupStatus, { bg: string; ring: string }> = {
  done: { bg: "bg-emerald-100 text-emerald-700", ring: "ring-emerald-400" },
  in_progress: { bg: "bg-blue-100 text-blue-700", ring: "ring-blue-400" },
  pending: { bg: "bg-gray-100 text-gray-500", ring: "ring-gray-300" },
  failed: { bg: "bg-red-100 text-red-700", ring: "ring-red-400" },
}

const RERUN_COLORS = { bg: "bg-amber-100 text-amber-800", ring: "ring-amber-400" }

interface StatusIconProps {
  status: TaskGroupStatus
  rerunning?: boolean
  size: number
}

function StatusIcon({ status, rerunning, size }: StatusIconProps) {
  if (rerunning) {
    return <RefreshCcw size={size} className="animate-spin" strokeWidth={3} />
  }
  switch (status) {
    case "done":
      return <Check size={size} strokeWidth={3} />
    case "in_progress":
      return <Loader2 size={size} className="animate-spin" />
    case "failed":
      return <X size={size} strokeWidth={3} />
    default:
      return <Circle size={Math.max(size - 2, 6)} />
  }
}

interface StepPillProps {
  step: StepInfo
  selected: boolean
  onClick: () => void
  /** Compact 模式：高度更小、字号更小，用于 fullscreen header. */
  compact?: boolean
  /** 重跑中：黄色 + refresh-ccw 图标（PR6 才会真正用上，PR2 先把 prop 暴露好）. */
  rerunning?: boolean
}

export const StepPill = forwardRef<HTMLButtonElement, StepPillProps>(function StepPill(
  { step, selected, onClick, compact = false, rerunning = false },
  ref,
) {
  const colors = rerunning ? RERUN_COLORS : STATUS_COLORS[step.status]
  const padding = compact ? "px-2 py-0.5" : "px-2.5 py-1"
  const fontSize = compact ? "text-[10px]" : "text-[11px]"
  const iconSize = compact ? 9 : 10
  const titleMaxWidth = compact ? "max-w-[60px]" : "max-w-[80px]"

  return (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      className={`flex shrink-0 items-center gap-1 rounded-full ${padding} ${fontSize} font-medium transition-all ${colors.bg} ${
        selected ? `ring-1 ring-inset ${colors.ring} shadow-sm` : "hover:opacity-80"
      }`}
    >
      <StatusIcon status={step.status} rerunning={rerunning} size={iconSize} />
      <span>{step.stepNumber}</span>
      <span className={`${titleMaxWidth} truncate`}>{step.stepTitle}</span>
    </button>
  )
})
