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

function PlanUpdateAttemptNotice({
  attempt,
  hasCurrent,
}: {
  attempt: ToolCallInfo
  hasCurrent: boolean
}) {
  const suffix = hasCurrent ? "，已保留上次进度" : ""
  const pending = attempt.status === "pending"
  const message = pending
    ? "正在更新任务进度…"
    : attempt.status === "cancelled"
      ? `任务进度更新已取消${suffix}`
      : attempt.status === "error"
        ? `任务进度更新失败${suffix}`
        : !parsePlanUpdate(attempt.arguments)
          ? `任务进度内容不完整${suffix}`
          : `任务进度尚未生效${suffix}`

  return (
    <div
      className={cn(
        "mb-2 flex items-center gap-2 rounded-xl border px-3 py-2 text-xs",
        pending
          ? "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))]"
          : "border-amber-500/30 bg-amber-500/10 text-[hsl(var(--foreground))]",
      )}
    >
      {pending ? (
        <Loader2 size={14} className="shrink-0 animate-spin" />
      ) : (
        <AlertCircle size={14} className="shrink-0 text-amber-500" />
      )}
      <span>{message}</span>
    </div>
  )
}

export function CurrentPlanPanelContent({ messages }: { messages: ChatMessage[] }) {
  const { current, latestAttempt } = getPlanUpdateDisplayState(messages)
  const pendingAttempt = latestAttempt?.id !== current?.id ? latestAttempt : null

  if (!current && !pendingAttempt) return null

  return (
    <>
      {pendingAttempt ? (
        <PlanUpdateAttemptNotice attempt={pendingAttempt} hasCurrent={current !== null} />
      ) : null}
      {current ? <PlanUpdateBlock toolCall={current} /> : null}
    </>
  )
}

export function CurrentPlanPanel({
  sessionId,
  maxWidthClassName = "max-w-3xl",
  className,
  innerClassName,
}: {
  sessionId: string
  maxWidthClassName?: string
  className?: string
  innerClassName?: string
}) {
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const hasPlanUpdate = useMemo(
    () => getPlanUpdateDisplayState(messages).latestAttempt !== null,
    [messages],
  )

  if (!hasPlanUpdate) return null

  return (
    <div className={cn("bg-[hsl(var(--background))] px-5 pt-3", className)}>
      <div className={cn("mx-auto", maxWidthClassName, innerClassName)}>
        <CurrentPlanPanelContent messages={messages} />
      </div>
    </div>
  )
}
