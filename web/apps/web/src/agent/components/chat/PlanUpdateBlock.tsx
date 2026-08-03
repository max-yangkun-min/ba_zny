import { Check, ChevronDown, ChevronUp, Circle, ListChecks, Loader2 } from "lucide-react"
import { useState } from "react"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import { cn } from "../../lib/utils"
import { formatToolName } from "./display-utils"

export type PlanStepStatus = "pending" | "in_progress" | "completed"

export interface PlanUpdateData {
  explanation?: string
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

    const candidate = raw as { explanation?: unknown; plan?: unknown }
    if (!Array.isArray(candidate.plan)) return null
    const explanation = candidate.explanation
    if (explanation != null && typeof explanation !== "string") return null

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
      ...(explanation?.trim() ? { explanation: explanation.trim() } : {}),
      plan: plan as PlanUpdateData["plan"],
    }
  } catch {
    return null
  }
}

export function PlanUpdateBlock({ toolCall }: { toolCall: ToolCallInfo }) {
  const [collapsed, setCollapsed] = useState(false)
  const data = parsePlanUpdate(toolCall.arguments)

  if (!data) return null

  const completed = data.plan.filter((item) => item.status === "completed").length

  return (
    <section className="overflow-hidden rounded-[18px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-sm">
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed((value) => !value)}
        className={cn(
          "flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-[hsl(var(--muted)/0.35)]",
          !collapsed && "border-b border-[hsl(var(--border))]",
        )}
      >
        <ListChecks size={17} className="shrink-0 text-blue-500" aria-hidden="true" />
        <h3 className="min-w-0 flex-1 text-sm font-semibold text-[hsl(var(--foreground))]">
          任务进度
        </h3>
        <span className="shrink-0 text-sm tabular-nums text-[hsl(var(--muted-foreground))]">
          {completed}/{data.plan.length}
        </span>
        {collapsed ? (
          <ChevronDown size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        ) : (
          <ChevronUp size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
        )}
      </button>

      {!collapsed ? (
        <>
          {data.explanation ? (
            <p className="border-b border-[hsl(var(--border))] px-4 py-2.5 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
              {data.explanation}
            </p>
          ) : null}

          <div className="flex max-h-56 flex-col gap-1 overflow-y-auto px-4 py-3">
            {data.plan.length === 0 ? (
              <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无任务步骤</span>
            ) : (
              data.plan.map((item, index) => (
                <div key={`${index}-${item.step}`} className="flex items-start gap-2.5 py-1.5">
                  {item.status === "completed" ? (
                    <Check size={17} strokeWidth={2.2} className="mt-0.5 shrink-0 text-emerald-500" />
                  ) : item.status === "in_progress" ? (
                    <Loader2 size={17} className="mt-0.5 shrink-0 animate-spin text-blue-500" />
                  ) : (
                    <Circle
                      size={17}
                      className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]/60"
                    />
                  )}
                  <span
                    className={cn(
                      "text-sm leading-5",
                      item.status === "completed"
                        ? "text-[hsl(var(--muted-foreground))] line-through"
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
        </>
      ) : null}
    </section>
  )
}
