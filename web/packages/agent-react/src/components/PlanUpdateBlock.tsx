import type { ChatMessage, ToolCallInfo } from "@blade-hq/agent-client"
import { Check, ChevronDown, Circle, CircleDot, ListChecks, Loader2 } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { cn } from "../lib/utils"
import { formatToolName } from "./display-utils"

export type PlanStepStatus = "pending" | "in_progress" | "completed"

export interface PlanUpdateData {
  plan: Array<{ step: string; status: PlanStepStatus }>
}

const PLAN_STEP_STATUSES = new Set<PlanStepStatus>(["pending", "in_progress", "completed"])

export const PLAN_AUTO_COLLAPSE_MS = 5_000

export function isPlanUpdateTool(toolCall: Pick<ToolCallInfo, "name">): boolean {
  return formatToolName(toolCall.name) === "UpdatePlan"
}

export interface PlanUpdateDisplayState {
  current: ToolCallInfo | null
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
      if (toolCall.status === "done" && parsePlanUpdate(toolCall.arguments)) current = toolCall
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
    return { plan: plan as PlanUpdateData["plan"] }
  } catch {
    return null
  }
}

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
  running?: boolean
}) {
  if (status === "completed") {
    return <Check size={size} strokeWidth={2} className="shrink-0 text-emerald-500" />
  }
  if (status === "in_progress") {
    return running ? (
      <Loader2 size={size} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
    ) : (
      <CircleDot size={size} className="shrink-0 text-amber-500" />
    )
  }
  return <Circle size={size} className="shrink-0 text-[hsl(var(--muted-foreground))]/60" />
}

export function PlanUpdateBlock({
  toolCall,
  running = false,
  autoReveal = false,
  className,
}: {
  toolCall: ToolCallInfo
  running?: boolean
  /** 实时收到的新进度短暂展开；加载历史时保持默认收起。 */
  autoReveal?: boolean
  className?: string
}) {
  const updateKey = `${toolCall.id}:${toolCall.arguments}`
  const revealKey = autoReveal ? updateKey : null
  const [collapsed, setCollapsed] = useState(!autoReveal)
  const collapseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const data = parsePlanUpdate(toolCall.arguments)

  useEffect(() => {
    if (!revealKey) return
    if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current)
    setCollapsed(false)
    collapseTimerRef.current = setTimeout(() => {
      setCollapsed(true)
      collapseTimerRef.current = null
    }, PLAN_AUTO_COLLAPSE_MS)
  }, [revealKey])

  useEffect(
    () => () => {
      if (collapseTimerRef.current) clearTimeout(collapseTimerRef.current)
    },
    [],
  )

  if (!data) return null
  const completed = data.plan.filter((item) => item.status === "completed").length
  const currentStep = pickCurrentPlanStep(data.plan)
  const pausedAtCurrentStep = !running && currentStep?.status === "in_progress"

  return (
    <section part="plan-block" className={cn("blade-chat-plan-block overflow-hidden", className)}>
      <button
        type="button"
        aria-expanded={!collapsed}
        onClick={() => {
          if (collapseTimerRef.current) {
            clearTimeout(collapseTimerRef.current)
            collapseTimerRef.current = null
          }
          setCollapsed((value) => !value)
        }}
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
              <span className="shrink-0 text-[11px] text-amber-500">已暂停</span>
            ) : null}
          </span>
        ) : (
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[11px] text-[hsl(var(--muted-foreground))]">
            <ListChecks size={14} className="shrink-0" aria-hidden="true" />
            <span className="truncate">任务进度</span>
            {pausedAtCurrentStep ? <span className="shrink-0 text-amber-500">已暂停</span> : null}
          </span>
        )}
        <span className="shrink-0 text-[11px] tabular-nums text-[hsl(var(--muted-foreground))]">
          {completed}/{data.plan.length}
        </span>
        <ChevronDown
          size={14}
          className={cn(
            "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform duration-300 ease-out motion-reduce:transition-none",
            !collapsed && "rotate-180",
          )}
        />
      </button>

      <div
        aria-hidden={collapsed}
        className={cn(
          "grid transition-[grid-template-rows,opacity] duration-300 ease-out motion-reduce:transition-none",
          collapsed ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr] opacity-100",
        )}
      >
        <div className="min-h-0 overflow-hidden">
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
        </div>
      </div>
    </section>
  )
}

export function CurrentPlanPanel({
  messages,
  running = false,
  revealRevision = 0,
  sessionId,
  className,
}: {
  messages: ChatMessage[]
  running?: boolean
  /** 仅实时成功的 update_plan 递增；历史 hydration 不得改变。 */
  revealRevision?: number
  sessionId?: string
  className?: string
}) {
  const { current, updating } = getPlanUpdateDisplayState(messages)
  const revealBaselinesRef = useRef(new Map([[sessionId, revealRevision]]))
  const autoReveal =
    (revealBaselinesRef.current.get(sessionId) ?? 0) !== revealRevision

  useEffect(() => {
    // 会话实例可能先于它的状态快照公开；尚无计划时不能提前消费该会话在
    // bootstrap 窗口收到的展开信号。
    if (!current) return
    revealBaselinesRef.current.set(sessionId, revealRevision)
  }, [current, revealRevision, sessionId])

  if (!current && !updating) return null

  return (
    <div part="plan" className={cn("blade-chat-plan mx-auto w-full max-w-[748px] px-4", className)}>
      {updating ? (
        <div className="mb-2 flex items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
          <Loader2 size={14} className="shrink-0 animate-spin" />
          <span>正在更新任务进度…</span>
        </div>
      ) : null}
      {current ? (
        <PlanUpdateBlock
          key={sessionId ?? "current-session"}
          toolCall={current}
          running={running}
          autoReveal={autoReveal}
        />
      ) : null}
    </div>
  )
}
