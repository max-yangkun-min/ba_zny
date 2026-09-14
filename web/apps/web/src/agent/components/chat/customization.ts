import { createElement, type ComponentProps, type ComponentType, type ReactNode } from "react"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import type { ContentBlock } from "../../schemas/projection"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import type { ChatInput } from "./ChatInput"
import type { ErrorChatMessage, UserChatMessage } from "./UserMessageBubble"

export type ChatViewClassNames = Partial<{
  root: string
  viewerBanner: string
  messageListRoot: string
  messageListViewport: string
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
  /**
   * 队列面板根节点。软件工厂把输入框根节点的左右内边距改成了 px-10! / px-2!，
   * 面板必须跟着同一个值，否则两者相接的那条缝上会一边宽一边窄。在这里重设
   * `--blade-chat-queue-gutter` 即可（面板默认值对应 px-5）。
   */
  queuePanelRoot: string
  skillStatusBarRoot: string
  skillStatusBarInner: string
}>

/**
 * 输入框（Composer）的 props 契约。
 * 直接取自 ChatInput，保证默认实现始终可赋值，且不随 ChatInput 演进而漂移。
 * 自定义实现只需取用其中关心的字段，其余忽略即可。
 */
export type ComposerProps = ComponentProps<typeof ChatInput>

export interface ChatViewComponents {
  EmptyState?: ComponentType
  UserMessage?: ComponentType<{ message: UserChatMessage; className?: string }>
  ErrorMessage?: ComponentType<{ message: ErrorChatMessage; className?: string }>
  AssistantTurn?: ComponentType<AssistantTurnComponentProps>
  ToolCall?: ComponentType<ToolCallComponentProps>
  SkillStatusBar?: ComponentType<SkillStatusBarComponentProps>
  /** 自定义输入框；不传时使用默认的 ChatInput。 */
  Composer?: ComponentType<ComposerProps>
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
  /** 打字机式显示节流下思考过程自己的追平状态，跟 isStreaming 不是一回事。 */
  isReasoningRevealing?: boolean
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
  /** 打开技能页；只作用于「已安装 N 个技能」这一条。 */
  onOpenSkills?: () => void
}

export function renderOptionalComponent<TProps extends object>(
  Component: ComponentType<TProps> | undefined,
  props: TProps,
): ReactNode {
  return Component ? createElement(Component, props) : null
}
