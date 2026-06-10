import { Eye } from "lucide-react"
import { useCallback, useMemo, type ReactNode } from "react"
import { useChat } from "../../hooks/use-chat"
import type { MessageContent } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { ChatInput } from "./ChatInput"
import { ConnectionBanner } from "./ConnectionBanner"
import { MessageList } from "./MessageList"
import type { ChatViewCustomization } from "./customization"

export interface ChatViewProps extends ChatViewCustomization {
  sessionId: string
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent
  onCommand?: (commandId: string) => void | Promise<void>
  canShareSession?: boolean
  onResyncSkills?: () => void
  isResyncingSkills?: boolean
}

export function ChatView({
  sessionId,
  renderAttachments,
  onBeforeSend,
  onCommand,
  canShareSession = false,
  onResyncSkills,
  isResyncingSkills = false,
  classNames,
  components,
  renderers,
}: ChatViewProps) {
  const {
    messages,
    isStreaming,
    isStopping,
    send,
    stop,
  } = useChat(sessionId)
  const session = useSessionStore((s) => s.sessions.find((ss) => ss.id === sessionId))
  const mode = useSessionStore((s) => s.modes[sessionId] ?? "executing")
  const toggleMode = useCallback(
    () => useSessionStore.getState().togglePlanningMode(sessionId),
    [sessionId],
  )
  const sessionStatus = session?.status
  const isViewer = session?.viewer_role === "viewer"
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

  const customization = useMemo(
    () => ({ classNames, components, renderers }),
    [classNames, components, renderers],
  )
  const SkillStatus = components?.SkillStatusBar

  return (
    <div className={`flex min-h-0 flex-1 flex-col overflow-hidden ${classNames?.root ?? ""}`}>
      {isViewer && (
        <div className={`flex items-center justify-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--card))] py-2 text-xs text-[hsl(var(--muted-foreground))] ${classNames?.viewerBanner ?? ""}`}>
          <Eye size={14} />
          你正在查看分享的会话（只读）
        </div>
      )}
      {!isViewer && <ConnectionBanner />}
      <MessageList
        key={sessionId}
        sessionId={sessionId}
        messages={messages}
        onAnswer={
          isViewer
            ? undefined
            : (msg, toolCallId, answerData) =>
                send(msg, mode, { tool_call_id: toolCallId, ...answerData })
        }
        sessionStatus={sessionStatus}
        onConfirmPlan={isViewer ? undefined : onConfirmPlan}
        customization={customization}
      />
      {!isViewer && (
        <ChatInput
          onSend={(msg, _targetSessionId, model) =>
            send(msg, mode, undefined, { model: model || undefined })
          }
          onStop={stop}
          isStreaming={isStreaming}
          isStopping={isStopping}
          mode={mode}
          onToggleMode={toggleMode}
          renderAttachments={renderAttachments}
          onBeforeSend={onBeforeSend}
          onCommand={onCommand}
          canShareSession={canShareSession}
          className={classNames?.chatInputRoot}
          innerClassName={classNames?.chatInputInner}
          SkillStatusBarComponent={SkillStatus}
          skillStatusBarClassName={classNames?.skillStatusBarRoot}
          skillStatusBarInnerClassName={classNames?.skillStatusBarInner}
          onResyncSkills={onResyncSkills}
          isResyncingSkills={isResyncingSkills}
        />
      )}
    </div>
  )
}
