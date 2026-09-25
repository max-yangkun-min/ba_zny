import { Loader2 } from "lucide-react"
import { useEffect, useMemo, useRef } from "react"
import type { ChatMessage } from "@blade-hq/agent-client/internal"
import { usePlanRevealRevision, useSessionState } from "./runtime/session-source"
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
  /** 会话是否还在执行；停止或加载历史时进度里的步骤不再转圈。 */
  running?: boolean
  /** 仅当前这次消息变更来自实时成功的 update_plan 时为 true。 */
  autoReveal?: boolean
  /** Key the plan block by session so switching sessions resets its local UI state. */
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
}: {
  sessionId: string
  /**
   * Wrapper classes applied only when there is a plan to show, so callers can
   * add chrome (e.g. the composer's bottom divider) without leaving an empty
   * bordered strip behind when the session never called `update_plan`.
   */
  className?: string
}) {
  const messages = useSessionState(sessionId, (state) => state.messages)
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const hideTodo = useHideTodo()
  const revealRevision = usePlanRevealRevision(sessionId)
  const { current, updating } = useMemo(() => getPlanUpdateDisplayState(messages), [messages])
  const hasPlanUpdate = current !== null || updating
  // 每个会话记一份「已经展开过的计数」：只有实时成功的 update_plan 让计数前进时才自动展开。
  // 会话实例可能先于它的状态快照公开；尚无计划时不能提前消费该会话在 bootstrap 窗口收到的展开信号。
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
