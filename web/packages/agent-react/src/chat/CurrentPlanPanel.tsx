import { Loader2 } from "lucide-react"
import { useEffect, useMemo, useRef } from "react"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import { usePlanRevealRevision, useSessionState } from "./runtime/session-source"
import { SessionPlan } from "./plan/PlanSurface"
import { useHideTodo } from "./runtime/environment"
import { getPlanUpdateDisplayState, parsePlanUpdate, PlanUpdateBlock } from "../components/PlanUpdateBlock"
import { cn } from "../lib/utils"
import { useChatCustomization } from "./customization"

function PlanUpdatingNotice() {
  return (
    <div className="mb-2 flex items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
      <Loader2 size={14} className="shrink-0 animate-spin" />
      <span>正在更新任务进度…</span>
    </div>
  )
}

export function CurrentPlanPanelContent({
  messages,
  running = false,
  autoReveal = false,
  sessionId,
  hideTodo = false,
}: {
  messages: ChatMessage[]
  running?: boolean
  autoReveal?: boolean
  sessionId?: string
  hideTodo?: boolean
}) {
  const { current, updating } = getPlanUpdateDisplayState(messages)

  if (hideTodo) return null
  if (!current && !updating) return null

  return (
    <>
      {updating ? <PlanUpdatingNotice /> : null}
      {current ? (
        <PlanUpdateBlock
          key={sessionId ?? "current-session"}
          toolCall={current}
          running={running}
          autoReveal={autoReveal}
        />
      ) : null}
    </>
  )
}

export function CurrentPlanPanel({
  sessionId,
  className,
  readOnly = false,
}: {
  sessionId: string
  readOnly?: boolean
  /**
   * Wrapper classes applied only when there is a plan to show, so callers can
   * add chrome (e.g. the composer's bottom divider) without leaving an empty
   * bordered strip behind when the session never called `update_plan`.
   */
  className?: string
}) {
  const messages = useSessionState(sessionId, (state) => state.messages)
  const activePlan = useSessionState(sessionId, (state) => state.activePlan)
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const hideTodo = useHideTodo()
  const revealRevision = usePlanRevealRevision(sessionId)
  const legacy = useMemo(() => activePlan ? null : getPlanUpdateDisplayState(messages), [activePlan, messages])
  const current = legacy?.current ?? null
  const updating = legacy?.updating ?? false
  const hasPlanUpdate = current !== null || updating
  const revealBaselinesRef = useRef(new Map([[sessionId, revealRevision]]))
  if (!revealBaselinesRef.current.has(sessionId)) revealBaselinesRef.current.set(sessionId, revealRevision)
  const autoReveal = (revealBaselinesRef.current.get(sessionId) ?? 0) !== revealRevision
  useEffect(() => {
    if (!current) return
    revealBaselinesRef.current.set(sessionId, revealRevision)
  }, [current, revealRevision, sessionId])
  const renderPlan = useChatCustomization()?.renderers?.planUpdate
  const parsedPlan = useMemo(
    () => (renderPlan && current ? parsePlanUpdate(current.arguments) : null),
    [current, renderPlan],
  )
  const customPlan = parsedPlan ? renderPlan?.({ plan: parsedPlan, running: isStreaming, sessionId }) : null

  if (activePlan) {
    if (hideTodo && activePlan.phase !== "draft") return null
    return (
      <div part="plan" data-plan-surface-slot="true" className={cn("blade-chat-plan py-2 empty:hidden", className)}>
        <SessionPlan sessionId={sessionId} readOnly={readOnly} />
      </div>
    )
  }
  if (hideTodo || !hasPlanUpdate) return null
  if (customPlan != null) return <>{customPlan}</>

  return (
    <div part="plan" className={cn("blade-chat-plan", className)}>
      <CurrentPlanPanelContent
        messages={messages}
        running={isStreaming}
        autoReveal={autoReveal}
        sessionId={sessionId}
        hideTodo={hideTodo}
      />
    </div>
  )
}
