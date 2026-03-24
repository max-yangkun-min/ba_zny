import { useCallback } from "react"
import { useChat } from "../../hooks/use-chat"
import { useRuntimeStore } from "../../stores/runtime-store"
import { useSessionStore } from "../../stores/session-store"
import { ChatInput } from "./ChatInput"
import { MessageList } from "./MessageList"
import { SkillStatusBar } from "./SkillStatusBar"

const EMPTY_EVENTS: Array<{
  id: string
  sessionId: string
  type: string
  title: string
  status: "info" | "running" | "done" | "error"
  timestamp: string
  loopName?: string
  detail?: string
}> = []

const STATUS_LABELS: Record<string, string> = {
  info: "信息",
  running: "运行中",
  done: "完成",
  error: "错误",
}

export function ChatView({ sessionId }: { sessionId: string }) {
  const {
    messages,
    isStreaming,
    streamingText,
    streamingReasoning,
    streamingLoopName,
    send,
    stop,
  } = useChat(sessionId)
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "planning")
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )
  const events = useRuntimeStore((s) => s.events[sessionId] ?? EMPTY_EVENTS)
  const sessionStatus = session?.status
  const latestEvent = events[events.length - 1]
  const onConfirmPlan = useCallback(
    (action: "execute" | "revise", text?: string) => {
      if (action === "execute") {
        send("计划已确认，开始执行", "executing")
      } else if (text) {
        send(text, "planning")
      }
    },
    [sessionId, send],
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {latestEvent && (
        <div className="border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-2">
          <div className="mx-auto flex max-w-3xl items-center gap-3 text-xs">
            <span className="rounded-full bg-[hsl(var(--accent))] px-2 py-1 text-[hsl(var(--muted-foreground))]">
              {STATUS_LABELS[latestEvent.status] ?? latestEvent.status}
            </span>
            <span className="font-medium text-[hsl(var(--foreground))]">{latestEvent.title}</span>
            {latestEvent.detail && (
              <span className="truncate text-[hsl(var(--muted-foreground))]">
                {latestEvent.detail}
              </span>
            )}
          </div>
        </div>
      )}
      <MessageList
        key={sessionId}
        sessionId={sessionId}
        messages={messages}
        streamingText={streamingText}
        streamingReasoning={streamingReasoning}
        streamingLoopName={streamingLoopName}
        isStreaming={isStreaming}
        onAnswer={(msg) => send(msg, mode)}
        sessionStatus={sessionStatus}
        onConfirmPlan={onConfirmPlan}
      />
      <SkillStatusBar />
      <ChatInput
        onSend={(msg) => send(msg, mode)}
        onStop={stop}
        isStreaming={isStreaming}
        mode={mode}
        onToggleMode={toggleMode}
      />
    </div>
  )
}
