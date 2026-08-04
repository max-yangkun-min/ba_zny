import { Check, ChevronDown, ChevronUp, Circle, ListChecks, Loader2 } from "lucide-react"
import { useState } from "react"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import { cn } from "../../lib/utils"
import { formatToolName } from "./display-utils"

export type PlanStepStatus = "pending" | "in_progress" | "completed"

export interface PlanUpdateData {
  plan: Array<{
    step: string
    status: PlanStepStatus
  }>
}

const PLAN_STEP_STATUSES = new Set<PlanStepStatus>([
  "pending",
  "in_progress",
  "completed",
])

export function isPlanUpdateTool(toolCall: ToolCallInfo): boolean {
  return formatToolName(toolCall.name) === "UpdatePlan"
}

export interface PlanUpdateDisplayState {
  current: ToolCallInfo | null
  latestAttempt: ToolCallInfo | null
}

export function getPlanUpdateDisplayState(messages: ChatMessage[]): PlanUpdateDisplayState {
  let current: ToolCallInfo | null = null
  let latestAttempt: ToolCallInfo | null = null
  for (const message of messages) {
    if ((message.loop_name ?? "root") !== "root") continue
    for (const toolCall of message.tool_calls ?? []) {
      if (!isPlanUpdateTool(toolCall)) continue
      latestAttempt = toolCall
      if (toolCall.status === "done" && parsePlanUpdate(toolCall.arguments)) {
        current = toolCall
      }
    }
  }
  return { current, latestAttempt }
}

export function parsePlanUpdate(argumentsJson: string): PlanUpdateData | null {
  try {
    const raw: unknown = JSON.parse(argumentsJson)
    if (!raw || typeof raw !== "object") return null

    const candidate = raw as { plan?: unknown }
    if (!Array.isArray(candidate.plan)) return null

    const plan = candidate.plan.map((item: unknown) => {
      if (!item || typeof item !== "object") return null
      const step = (item as { step?: unknown }).step
      const status = (item as { status?: unknown }).status
      if (
        typeof step !== "string" ||
        !step.trim() ||
        typeof status !== "string" ||
        !PLAN_STEP_STATUSES.has(status as PlanStepStatus)
      ) {
        return null
      }
      return { step: step.trim(), status: status as PlanStepStatus }
    })
    if (plan.some((item: unknown) => item === null)) return null
    if (plan.filter((item) => item?.status === "in_progress").length > 1) return null

    return {
      plan: plan as PlanUpdateData["plan"],
    }
  } catch {
    return null
  }
}

function PlanStepIcon({ status, size = 17 }: { status: PlanStepStatus; size?: number }) {
  if (status === "completed") {
    return <Check size={size} strokeWidth={2.2} className="shrink-0 text-emerald-500" />
  }
  if (status === "in_progress") {
    return <Loader2 size={size} className="shrink-0 animate-spin text-blue-500" />
  }
  return <Circle size={size} className="shrink-0 text-[hsl(var(--muted-foreground))]/60" />
}

export function PlanUpdateBlock({ toolCall }: { toolCall: ToolCallInfo }) {
  const [collapsed, setCollapsed] = useState(false)
  const data = parsePlanUpdate(toolCall.arguments)

  if (!data) return null

  const completed = data.plan.filter((item) => item.status === "completed").length
  const lastTask = data.plan[data.plan.length - 1] ?? null

  return (
    <section className="overflow-hidden">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
        className={cn(
          "flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[hsl(var(--muted)/0.3)]",
          !collapsed && "border-b border-[hsl(var(--border))]",
        )}
      >
        {collapsed && lastTask ? (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-[hsl(var(--foreground))]">
            <PlanStepIcon status={lastTask.status} size={14} />
            <span className="truncate">{lastTask.step}</span>
          </span>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            <ListChecks size={13} className="shrink-0" aria-hidden="true" />
            <span className="truncate">任务进度</span>
          </span>
        )}
        <span className="shrink-0 text-[11px] tabular-nums text-[hsl(var(--muted-foreground))]">
          {completed}/{data.plan.length}
        </span>
        {collapsed ? (
          <ChevronDown size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronUp size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        )}
      </button>

      {!collapsed ? (
        <div className="flex max-h-40 flex-col gap-0.5 overflow-y-auto px-3 py-2">
          {data.plan.length === 0 ? (
            <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无任务步骤</span>
          ) : (
            data.plan.map((item, index) => (
              <div key={`${index}-${item.step}`} className="flex items-start gap-2 py-0.5">
                <span className="mt-[3px] flex shrink-0">
                  <PlanStepIcon status={item.status} size={14} />
                </span>
                <span
                  className={cn(
                    "min-w-0 flex-1 break-words text-[13px] leading-5",
                    item.status === "completed"
                      ? "text-[hsl(var(--muted-foreground))]"
                      : item.status === "in_progress"
                        ? "font-medium text-[hsl(var(--foreground))]"
                        : "text-[hsl(var(--muted-foreground))]",
                  )}
                >
                  {item.step}
                </span>
              </div>
            ))
          )}
        </div>
      ) : null}
    </section>
  )
}
