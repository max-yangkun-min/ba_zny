import type { ChatMessage } from "@/agent"
import type { AskUserAnswerData } from "@/agent/components/chat/AskUserQuestionBlock"
import {
  AssistantTurnBlock,
  ContextCard,
  ErrorMessageBlock,
  UserMessageBubble,
  isErrorMessage,
  isUserMessage,
} from "@/agent/components/chat"

interface Props {
  message: ChatMessage
  turnKey: string
  sessionId: string
  isStreaming?: boolean
  forceExpanded?: boolean
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
}

export function ShipAttackRootMessage({
  message,
  turnKey,
  sessionId,
  isStreaming = message.status === "streaming",
  forceExpanded,
  onAnswer,
  sessionStatus,
}: Props) {
  if (message.kind === "context") {
    return message.context ? <ContextCard context={message.context} /> : null
  }
  if (message.role === "assistant") {
    return (
      <AssistantTurnBlock
        turnKey={turnKey}
        sessionId={sessionId}
        messages={[message]}
        isStreaming={isStreaming}
        onAnswer={onAnswer}
        sessionStatus={sessionStatus}
        forceExpanded={forceExpanded}
      />
    )
  }
  if (isUserMessage(message)) {
    return <UserMessageBubble message={message} />
  }
  if (isErrorMessage(message)) {
    return <ErrorMessageBlock message={message} />
  }
  return null
}
