import { Check, Circle, Clock, Loader2, X } from "lucide-react"
import { useEffect, useRef } from "react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { useShipAttackStore } from "../store"

const STATUS_COLORS: Record<TaskGroupStatus, { bg: string; ring: string }> = {
  done: {
    bg: "bg-emerald-100 text-emerald-700",
    ring: "ring-emerald-400",
  },
  in_progress: {
    bg: "bg-blue-100 text-blue-700",
    ring: "ring-blue-400",
  },
  pending: {
    bg: "bg-gray-100 text-gray-500",
    ring: "ring-gray-300",
  },
  failed: {
    bg: "bg-red-100 text-red-700",
    ring: "ring-red-400",
  },
}

function StatusIcon({ status }: { status: TaskGroupStatus }) {
  switch (status) {
    case "done":
      return <Check size={10} strokeWidth={3} />
    case "in_progress":
      return <Loader2 size={10} className="animate-spin" />
    case "failed":
      return <X size={10} strokeWidth={3} />
    default:
      return <Circle size={8} />
  }
}

export function HorizontalStepBar() {
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const requestScrollToStep = useShipAttackStore((s) => s.requestScrollToStep)

  const scrollRef = useRef<HTMLDivElement>(null)
  const pillRefs = useRef(new Map<number, HTMLButtonElement>())

  // Auto-scroll selected pill into view (manual scrollLeft to avoid cross-container scroll)
  useEffect(() => {
    if (selectedStepIndex == null) return
    const pill = pillRefs.current.get(selectedStepIndex)
    const container = scrollRef.current
    if (pill && container) {
      const left = pill.offsetLeft - container.clientWidth / 2 + pill.offsetWidth / 2
      container.scrollTo({ left: Math.max(0, left), behavior: "smooth" })
    }
  }, [selectedStepIndex])

  if (steps.length === 0) {
    return (
      <div className="flex items-center justify-center px-4 py-2 text-[hsl(var(--muted-foreground))]">
        <Clock size={12} className="mr-1.5 opacity-40" />
        <span className="text-[11px]">等待执行流程</span>
      </div>
    )
  }

  return (
    <div
      ref={scrollRef}
      className="flex items-center gap-1.5 overflow-x-auto px-3 py-2 scrollbar-none"
    >
      {steps.map((step, idx) => {
        const colors = STATUS_COLORS[step.status]
        const isSelected = selectedStepIndex === idx

        const handleClick = () => {
          const target = isSelected ? null : idx
          selectStep(target)
          requestScrollToStep(target)
        }

        return (
          <button
            key={step.stepNumber}
            ref={(el) => {
              if (el) pillRefs.current.set(idx, el)
              else pillRefs.current.delete(idx)
            }}
            type="button"
            onClick={handleClick}
            className={`flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition-all ${colors.bg} ${
              isSelected ? `ring-2 ${colors.ring} shadow-sm` : "hover:opacity-80"
            }`}
          >
            <StatusIcon status={step.status} />
            <span>{step.stepNumber}</span>
            <span className="max-w-[80px] truncate">{step.stepTitle}</span>
          </button>
        )
      })}
    </div>
  )
}
