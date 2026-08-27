import { Check, ChevronDown, ChevronUp, Circle, CircleDot, ListChecks, Loader2 } from "lucide-react"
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
  /**
   * 最后一次更新还在输出中，此时显示"正在更新"。失败、取消、内容不完整、上一轮遗留的
   * pending 都不算——任务进度只是辅助信息，这些异常一律不提示，保留上次进度就够了。
   */
  updating: boolean
}

export function getPlanUpdateDisplayState(messages: ChatMessage[]): PlanUpdateDisplayState {
  let current: ToolCallInfo | null = null
  let latestAttempt: ToolCallInfo | null = null
  let latestAttemptStreaming = false
  for (const message of messages) {
    if ((message.loop_name ?? "root") !== "root") continue
    for (const toolCall of message.tool_calls ?? []) {
      if (!isPlanUpdateTool(toolCall)) continue
      latestAttempt = toolCall
      latestAttemptStreaming = message.status === "streaming"
      if (toolCall.status === "done" && parsePlanUpdate(toolCall.arguments)) {
        current = toolCall
      }
    }
  }
  return {
    current,
    updating: latestAttempt?.status === "pending" && latestAttemptStreaming,
  }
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

/**
 * 折叠时只显示一条，应该是"现在做到哪了"：优先正在进行的步骤，其次第一个还没开始的
 * 步骤，全部完成时回落到最后一条。
 */
export function pickCurrentPlanStep(
  plan: PlanUpdateData["plan"],
): PlanUpdateData["plan"][number] | null {
  return (
    plan.find((item) => item.status === "in_progress") ??
    plan.find((item) => item.status === "pending") ??
    plan[plan.length - 1] ??
    null
  )
}

function PlanStepIcon({
  status,
  size = 17,
  running = false,
}: {
  status: PlanStepStatus
  size?: number
  /** 会话仍在执行时，进行中的步骤才转圈；已停止或加载历史时用静态图标。 */
  running?: boolean
}) {
  if (status === "completed") {
    return <Check size={size} strokeWidth={2} className="shrink-0 text-[hsl(var(--swf-success))]" />
  }
  if (status === "in_progress") {
    return running ? (
      <Loader2 size={size} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
    ) : (
      <CircleDot size={size} className="shrink-0 text-[hsl(var(--swf-warning))]" />
    )
  }
  return <Circle size={size} className="shrink-0 text-[hsl(var(--muted-foreground))]/60" />
}

export function PlanUpdateBlock({
  toolCall,
  running = false,
}: {
  toolCall: ToolCallInfo
  running?: boolean
}) {
  // Keep the composer compact by default; users can expand the panel when
  // they need to inspect every task step.
  const [collapsed, setCollapsed] = useState(true)
  const data = parsePlanUpdate(toolCall.arguments)

  if (!data) return null

  const completed = data.plan.filter((item) => item.status === "completed").length
  const currentStep = pickCurrentPlanStep(data.plan)
  const pausedAtCurrentStep = !running && currentStep?.status === "in_progress"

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
        {collapsed && currentStep ? (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-[hsl(var(--foreground))]">
            <PlanStepIcon status={currentStep.status} size={14} running={running} />
            <span className="truncate">{currentStep.step}</span>
            {pausedAtCurrentStep ? (
              <span className="shrink-0 text-[11px] text-[hsl(var(--swf-warning))]">已暂停</span>
            ) : null}
          </span>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            <ListChecks size={14} className="shrink-0" aria-hidden="true" />
            <span className="truncate">任务进度</span>
            {pausedAtCurrentStep ? (
              <span className="shrink-0 text-[hsl(var(--swf-warning))]">已暂停</span>
            ) : null}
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
                  <PlanStepIcon status={item.status} size={14} running={running} />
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
