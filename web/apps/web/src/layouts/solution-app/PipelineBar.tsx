import { cn } from "@blade-hq/agent-kit/react"
import type { SolutionAppState } from "@blade-hq/agent-kit/react"

type PipelineStep = SolutionAppState["pipeline"][number]

const statusStyles: Record<PipelineStep["status"], { circle: string; icon: string; bar: string }> = {
  done: {
    circle: "bg-emerald-100 dark:bg-emerald-900/30",
    icon: "text-emerald-600 dark:text-emerald-400",
    bar: "bg-emerald-400",
  },
  active: {
    circle: "bg-amber-100 dark:bg-amber-900/30 animate-pulse",
    icon: "text-amber-600 dark:text-amber-400",
    bar: "bg-border",
  },
  pending: {
    circle: "bg-muted",
    icon: "text-muted-foreground",
    bar: "bg-border",
  },
  error: {
    circle: "bg-red-100 dark:bg-red-900/30",
    icon: "text-red-600 dark:text-red-400",
    bar: "bg-red-400",
  },
}

function getStyle(status: string) {
  return statusStyles[status as PipelineStep["status"]] ?? statusStyles.pending
}

function StepIcon({ status }: { status: string }) {
  const style = getStyle(status)
  if (status === "done") {
    return (
      <svg aria-hidden="true" className={cn("h-3.5 w-3.5", style.icon)} fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
      </svg>
    )
  }
  if (status === "active") {
    return (
      <svg aria-hidden="true" className={cn("h-3.5 w-3.5", style.icon)} fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth={2}
          d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
        />
      </svg>
    )
  }
  if (status === "error") {
    return (
      <svg aria-hidden="true" className={cn("h-3.5 w-3.5", style.icon)} fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
      </svg>
    )
  }
  return (
    <svg aria-hidden="true" className={cn("h-3.5 w-3.5", style.icon)} fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth={2}
        d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
      />
    </svg>
  )
}

export function PipelineBar({
  steps,
  className,
}: {
  steps: PipelineStep[] | undefined
  className?: string
}) {
  if (!steps?.length) return null

  return (
    <div className={cn("flex items-center gap-0", className)}>
      {steps.map((step, i) => {
        const style = getStyle(step.status)
        const prevDone = i > 0 && steps[i - 1].status === "done"
        return (
          <div key={step.id} className="contents">
            {i > 0 && (
              <div
                className={cn("h-0.5 min-w-2 flex-1", prevDone && step.status === "done" ? "bg-emerald-400" : "bg-border")}
              />
            )}
            <div className="flex shrink-0 flex-col items-center gap-1">
              <div className={cn("flex h-7 w-7 items-center justify-center rounded-full", style.circle)}>
                <StepIcon status={step.status} />
              </div>
              <span
                className={cn(
                  "whitespace-nowrap text-[10px] font-medium",
                  step.status === "done" && "text-emerald-600 dark:text-emerald-400",
                  step.status === "active" && "font-semibold text-amber-700 dark:text-amber-400",
                  step.status === "error" && "text-red-600 dark:text-red-400",
                  step.status === "pending" && "text-muted-foreground",
                )}
              >
                {step.label}
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
