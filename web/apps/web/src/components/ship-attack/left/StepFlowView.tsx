import { Check, Circle, Clock, Loader2, X } from "lucide-react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { useShipAttackStore } from "../store"

const STATUS_COLORS: Record<TaskGroupStatus, { bg: string; ring: string; text: string; line: string }> = {
  done: {
    bg: "bg-emerald-100 text-emerald-700",
    ring: "ring-emerald-400",
    text: "text-emerald-600",
    line: "bg-emerald-300",
  },
  in_progress: {
    bg: "bg-blue-100 text-blue-700",
    ring: "ring-blue-400",
    text: "text-blue-600",
    line: "bg-blue-300",
  },
  pending: {
    bg: "bg-gray-100 text-gray-500",
    ring: "ring-gray-300",
    text: "text-gray-400",
    line: "bg-gray-200",
  },
  failed: {
    bg: "bg-red-100 text-red-700",
    ring: "ring-red-400",
    text: "text-red-600",
    line: "bg-red-300",
  },
}

function StatusIcon({ status }: { status: TaskGroupStatus }) {
  switch (status) {
    case "done":
      return <Check size={12} strokeWidth={3} />
    case "in_progress":
      return <Loader2 size={12} className="animate-spin" />
    case "failed":
      return <X size={12} strokeWidth={3} />
    default:
      return <Circle size={10} />
  }
}

export function StepFlowView() {
  const steps = useShipAttackStore((s) => s.steps)
  const selectedStepIndex = useShipAttackStore((s) => s.selectedStepIndex)
  const selectStep = useShipAttackStore((s) => s.selectStep)
  const requestScrollToStep = useShipAttackStore((s) => s.requestScrollToStep)

  if (steps.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center text-[hsl(var(--muted-foreground))]">
        <Clock size={24} className="mb-2 opacity-40" />
        <span className="text-xs">等待规划完成后显示执行流程</span>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-0 py-2">
      {steps.map((step, idx) => {
        const colors = STATUS_COLORS[step.status]
        const isSelected = selectedStepIndex === idx
        const isLast = idx === steps.length - 1

        const handleClick = () => {
          const target = isSelected ? null : idx
          selectStep(target)
          requestScrollToStep(target)
        }

        return (
          <div key={step.stepNumber} className="relative flex items-stretch">
            {/* Vertical line + icon column */}
            <div className="flex w-8 flex-shrink-0 flex-col items-center">
              {/* Icon circle */}
              <button
                type="button"
                onClick={handleClick}
                className={`relative z-10 flex h-6 w-6 items-center justify-center rounded-full ${colors.bg} ${
                  isSelected ? `ring-2 ${colors.ring}` : ""
                } transition-all hover:scale-110`}
              >
                <StatusIcon status={step.status} />
              </button>
              {/* Connector line */}
              {!isLast && (
                <div className={`w-0.5 flex-1 ${colors.line} transition-colors`} />
              )}
            </div>

            {/* Step content */}
            <button
              type="button"
              onClick={handleClick}
              className={`ml-2 mb-2 flex flex-1 items-center gap-2 rounded-lg px-3 py-2 text-left transition-colors ${
                isSelected
                  ? "bg-[hsl(var(--accent))] ring-1 ring-[hsl(var(--ring)/0.3)]"
                  : "hover:bg-[hsl(var(--accent)/0.5)]"
              }`}
            >
              <span className="flex-1 truncate text-xs font-medium text-[hsl(var(--foreground))]">
                {step.stepNumber}. {step.stepTitle}
              </span>
              {step.files.length > 0 && (
                <span className="shrink-0 rounded-full bg-[hsl(var(--primary)/0.1)] px-1.5 py-0.5 text-[10px] font-medium text-[hsl(var(--primary))]">
                  {step.files.length}
                </span>
              )}
            </button>
          </div>
        )
      })}
    </div>
  )
}
