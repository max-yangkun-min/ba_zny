import { useCallback, type ReactNode } from "react"
import { useChat } from "../../hooks/use-chat"
import type { MessageContent } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { ChatInput } from "./ChatInput"
import { MessageList } from "./MessageList"
import { SkillStatusBar } from "./SkillStatusBar"

interface ChatViewProps {
  sessionId: string
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent
}

export function ChatView({
  sessionId,
  renderAttachments,
  onBeforeSend,
}: ChatViewProps) {
  const {
    messages,
    isStreaming,
    send,
    stop,
  } = useChat(sessionId)
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "planning")
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )
  const sessionStatus = session?.status
  const onConfirmPlan = useCallback(
    (action: "execute" | "revise", text?: string) => {
      if (action === "execute") {
        send("计划已确认，开始执行", "executing")
      } else if (text) {
        send(text, "planning")
      }
    },
    [send],
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <MessageList
        key={sessionId}
        sessionId={sessionId}
        messages={messages}
        onAnswer={(msg, toolCallId, answerData) =>
          send(msg, mode, { tool_call_id: toolCallId, ...answerData })
        }
        sessionStatus={sessionStatus}
        onConfirmPlan={onConfirmPlan}
      />
      <SkillStatusBar sessionId={sessionId} />
      <ChatInput
        onSend={(msg) => send(msg, mode)}
        onStop={stop}
        isStreaming={isStreaming}
        mode={mode}
        onToggleMode={toggleMode}
        renderAttachments={renderAttachments}
        onBeforeSend={onBeforeSend}
      />
    </div>
  )
}
