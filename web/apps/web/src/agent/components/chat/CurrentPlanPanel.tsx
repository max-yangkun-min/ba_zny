import { AlertCircle, Loader2 } from "lucide-react"
import { useMemo } from "react"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { cn } from "../../lib/utils"
import {
  getPlanUpdateDisplayState,
  parsePlanUpdate,
  PlanUpdateBlock,
} from "./PlanUpdateBlock"

const EMPTY_MESSAGES: ChatMessage[] = []

function describeAttempt(attempt: ToolCallInfo, suffix: string, streaming: boolean): string {
  if (attempt.status === "pending") {
    // 这次更新自己还在输出时才算"正在更新"；停止后遗留的 pending 只说明它没跑完。
    return streaming ? "正在更新任务进度…" : `任务进度更新未完成${suffix}`
  }
  if (attempt.status === "cancelled") return `任务进度更新已取消${suffix}`
  if (attempt.status === "error") return `任务进度更新失败${suffix}`
  if (!parsePlanUpdate(attempt.arguments)) return `任务进度内容不完整${suffix}`
  return `任务进度尚未生效${suffix}`
}

function PlanUpdateAttemptNotice({
  attempt,
  hasCurrent,
  streaming,
}: {
  attempt: ToolCallInfo
  hasCurrent: boolean
  streaming: boolean
}) {
  const suffix = hasCurrent ? "，已保留上次进度" : ""
  const pending = attempt.status === "pending" && streaming
  const message = describeAttempt(attempt, suffix, streaming)

  return (
    <div
      className={cn(
        "mb-2 flex items-center gap-2 rounded-xl border px-3 py-2 text-xs",
        pending
          ? "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]"
          : "border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] text-[hsl(var(--foreground))]",
      )}
    >
      {pending ? (
        <Loader2 size={14} className="shrink-0 animate-spin" />
      ) : (
        <AlertCircle size={14} className="shrink-0 text-[hsl(var(--swf-warning))]" />
      )}
      <span>{message}</span>
    </div>
  )
}

export function CurrentPlanPanelContent({
  messages,
  running = false,
}: {
  messages: ChatMessage[]
  /** 会话是否还在执行；停止或加载历史时进度里的步骤不再转圈。 */
  running?: boolean
}) {
  const { current, latestAttempt, latestAttemptStreaming } = getPlanUpdateDisplayState(messages)
  const pendingAttempt = latestAttempt?.id !== current?.id ? latestAttempt : null

  if (!current && !pendingAttempt) return null

  return (
    <>
      {pendingAttempt ? (
        <PlanUpdateAttemptNotice
          attempt={pendingAttempt}
          hasCurrent={current !== null}
          streaming={latestAttemptStreaming}
        />
      ) : null}
      {current ? <PlanUpdateBlock toolCall={current} running={running} /> : null}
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
  const hasPlanUpdate = useMemo(
    () => getPlanUpdateDisplayState(messages).latestAttempt !== null,
    [messages],
  )

  if (!hasPlanUpdate) return null

  return (
    <div className={className}>
      <CurrentPlanPanelContent messages={messages} running={isStreaming} />
    </div>
  )
}
