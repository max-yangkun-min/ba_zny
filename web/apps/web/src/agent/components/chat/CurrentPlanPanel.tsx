import { Loader2 } from "lucide-react"
import { useEffect, useMemo, useRef } from "react"
import type { ChatMessage } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { useHideTodoPreference } from "../../hooks/use-todo-preference"
import { getPlanUpdateDisplayState, PlanUpdateBlock } from "./PlanUpdateBlock"

const EMPTY_MESSAGES: ChatMessage[] = []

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
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const { data: hideTodo } = useHideTodoPreference()
  const revealRevision = useChatStore((state) => state.planRevealRevision[sessionId] ?? 0)
  const revealBaselineRef = useRef({ sessionId, revision: revealRevision })
  const autoReveal =
    revealBaselineRef.current.sessionId === sessionId &&
    revealBaselineRef.current.revision !== revealRevision
  useEffect(() => {
    revealBaselineRef.current = { sessionId, revision: revealRevision }
  }, [revealRevision, sessionId])
  const hasPlanUpdate = useMemo(() => {
    const { current, updating } = getPlanUpdateDisplayState(messages)
    return current !== null || updating
  }, [messages])

  if (hideTodo || !hasPlanUpdate) return null

  return (
    <div className={className}>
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
