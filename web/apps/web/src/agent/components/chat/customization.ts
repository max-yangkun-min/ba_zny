import { createElement, type ComponentType, type ReactNode } from "react"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import type { ContentBlock } from "../../schemas/projection"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import type { ErrorChatMessage, UserChatMessage } from "./UserMessageBubble"

export type ChatViewClassNames = Partial<{
  root: string
  viewerBanner: string
  messageListRoot: string
  messageListContent: string
  messageListInner: string
  emptyState: string
  userMessage: string
  errorMessage: string
  assistantTurn: string
  assistantText: string
  toolCall: string
  chatInputRoot: string
  chatInputInner: string
  skillStatusBarRoot: string
  skillStatusBarInner: string
}>

export interface ChatViewComponents {
  EmptyState?: ComponentType
  UserMessage?: ComponentType<{ message: UserChatMessage; className?: string }>
  ErrorMessage?: ComponentType<{ message: ErrorChatMessage; className?: string }>
  AssistantTurn?: ComponentType<AssistantTurnComponentProps>
  ToolCall?: ComponentType<ToolCallComponentProps>
  SkillStatusBar?: ComponentType<SkillStatusBarComponentProps>
}

export interface ChatViewRenderers {
  tool?: Record<string, ComponentType<ToolRendererProps>>
}

export interface ChatViewCustomization {
  classNames?: ChatViewClassNames
  components?: ChatViewComponents
  renderers?: ChatViewRenderers
}

export interface AssistantTurnComponentProps {
  turnKey: string
  sessionId: string
  messages: ChatMessage[]
  isStreaming?: boolean
  isLastTurn?: boolean
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  level?: 1 | 2
  forceExpanded?: boolean
  customization?: ChatViewCustomization
}

export interface ToolCallComponentProps {
  toolCall: ToolCallInfo
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  answered?: boolean
  answerData?: AskUserAnswerData
  sessionId?: string
  sessionStatus?: string
  level?: 1 | 2
  turnBlocks?: ContentBlock[]
  reasoning?: string
  customization?: ChatViewCustomization
}

export interface ToolRendererProps {
  toolCall: ToolCallInfo
  sessionId?: string
}

export interface SkillStatusBarComponentProps {
  sessionId: string
  onResync?: () => void
  isResyncing?: boolean
  vertical?: boolean
  className?: string
  innerClassName?: string
}

export function renderOptionalComponent<TProps extends object>(
  Component: ComponentType<TProps> | undefined,
  props: TProps,
): ReactNode {
  return Component ? createElement(Component, props) : null
}
