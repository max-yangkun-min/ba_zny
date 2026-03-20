import { Check, Circle, Loader2, X } from "lucide-react"
import type { TaskGroupStatus } from "../../task/task-hierarchy"
import { useShipAttackStore } from "../store"

const STATUS_COLORS: Record<TaskGroupStatus, { bg: string; ring: string; text: string }> = {
  done: {
    bg: "bg-emerald-100 text-emerald-700",
    ring: "ring-emerald-300",
    text: "text-emerald-600",
  },
  in_progress: {
    bg: "bg-blue-100 text-blue-700",
    ring: "ring-blue-300",
    text: "text-blue-600",
  },
  pending: {
    bg: "bg-gray-100 text-gray-500",
    ring: "ring-gray-200",
    text: "text-gray-400",
  },
  failed: {
    bg: "bg-red-100 text-red-700",
    ring: "ring-red-300",
    text: "text-red-600",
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

export function PlanProgressBar() {
  const phases = useShipAttackStore((s) => s.phases)
  const activePhaseIndex = useShipAttackStore((s) => s.activePhaseIndex)
  const setActivePhaseIndex = useShipAttackStore((s) => s.setActivePhaseIndex)

  if (phases.length === 0) return null

  return (
    <div className="border-t border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
      <div className="flex items-center gap-1 overflow-x-auto">
        {phases.map((phase, idx) => {
          const colors = STATUS_COLORS[phase.status]
          const isActive = activePhaseIndex === idx

          return (
            <div key={phase.phaseNumber} className="flex items-center">
              {idx > 0 && (
                <div
                  className={`h-px w-4 shrink-0 ${
                    phase.status === "done" || phase.status === "in_progress"
                      ? "bg-blue-300"
                      : "bg-gray-200"
                  }`}
                />
              )}
              <button
                type="button"
                onClick={() => setActivePhaseIndex(idx)}
                title={phase.phaseTitle}
                className={`flex shrink-0 items-center gap-1.5 rounded-full px-2 py-1 text-[11px] transition-all ${
                  colors.bg
                } ${isActive ? `ring-2 ${colors.ring} shadow-sm` : "opacity-75 hover:opacity-100"}`}
              >
                <span className="flex h-4 w-4 items-center justify-center rounded-full bg-white/60">
                  <StatusIcon status={phase.status} />
                </span>
                <span className="max-w-[140px] truncate font-medium">
                  {phase.phaseNumber}. {phase.phaseTitle}
                </span>
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}
