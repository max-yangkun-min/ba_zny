import { createContext, createElement, type ComponentType, type ReactNode, useContext } from "react"
import type { ChatMessage, MessageContent, ToolCallInfo } from "@blade-hq/agent-client/internal"
import type { ContentBlock } from "@blade-hq/agent-client/internal"
import type { AskUserAnswerData, AskUserQuestionData } from "./AskUserQuestionBlock"
import type { PlanUpdateData } from "../components/PlanUpdateBlock"
import type { ChatSendExtras } from "./runtime/actions"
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

/** 输入框提交时的附加项（模型、推理档位、知识库等由富输入给出）。 */
export interface ChatSendOptions
  extends Pick<ChatSendExtras, "thinkingOverride" | "reasoningLevel" | "kbIds" | "topicAssetRefs" | "queueWhenRunning"> {
  /** 附件实际上传到的会话（首页新建会话时由输入框给出）。 */
  targetSessionId?: string
  /** 本条消息用的模型；null 表示沿用会话已保存的模型。 */
  model?: string | null
}

/**
 * 输入框（Composer）的 props 契约：聊天面板传给输入框的全部内容。
 * 轻输入（SDK 默认）只用其中一部分；富输入（`@blade-hq/agent-react/rich-input`）用全部。
 * 自定义实现只需取用其中关心的字段，其余忽略即可。
 */
export interface ComposerProps {
  /** 当前会话；轻输入据此接住 `AgentSession.insertText` / `attach`。 */
  sessionId?: string
  onSend: (message: MessageContent, options?: ChatSendOptions) => boolean | Promise<boolean>
  onStop: () => void | Promise<void>
  isStreaming: boolean
  /** 宿主是否渲染了队列面板；没有面板时不给"运行中提交"入口。 */
  queueWhileRunning?: boolean
  isCompacting?: boolean
  isStopping?: boolean
  mode?: "planning" | "executing"
  onToggleMode?: () => void
  renderAttachments?: () => ReactNode
  onBeforeSend?: (content: MessageContent) => MessageContent | Promise<MessageContent>
  onCommand?: (commandId: string) => void | Promise<void>
  canCreateBoardTask?: boolean
  canShareSession?: boolean
  /** 输入框顶部的任务进度面板（与输入框共用边框）。 */
  planPanel?: ReactNode
  /** 内层最大宽度的 Tailwind 类，默认 `max-w-3xl`。 */
  maxWidthClassName?: string
  /** 上方紧贴着队列面板时置 true：上两角改成直角。 */
  mergesWithPanelAbove?: boolean
  className?: string
  innerClassName?: string
  SkillStatusBarComponent?: ComponentType<SkillStatusBarComponentProps>
  skillStatusBarClassName?: string
  skillStatusBarInnerClassName?: string
  onResyncSkills?: () => void
  isResyncingSkills?: boolean
  onOpenSkills?: () => void
  inputLabel?: string
  placeholderText?: string
  onDoubleEscape?: (anchorRect: DOMRect | null) => void
  composerHint?: ReactNode
  statusBarAddon?: ReactNode
  slotBelowActions?: ReactNode
  initialDraft?: string
  initialDraftKey?: string
  /** 精简附加控件（精简渲染模式）。 */
  lite?: boolean
}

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

/** 工具调用渲染器：返回 null 走默认渲染。 */
export type ToolCallRenderer = (info: ToolCallInfo) => ReactNode | null

/** 用户消息渲染器：`message` 是投影层给出的用户消息。 */
export interface UserMessageRendererProps {
  message: ChatMessage
}

/** 助手正文渲染器：`compact` 为真时正文在执行过程里，字号更小。 */
export interface AssistantTextRendererProps {
  message: ChatMessage
  streaming: boolean
  compact: boolean
  sessionId?: string
}

/** 提问卡渲染器：字段与 `AskUserQuestionBlock` 的 props 一致。 */
export interface AskUserQuestionRendererProps {
  data: AskUserQuestionData
  answered: boolean
  toolCallId: string
  sessionStatus: string
  answerData?: AskUserAnswerData
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
}

/** 计划面板渲染器：`plan` 是最近一次成功的 update_plan 解析结果。 */
export interface PlanUpdateRendererProps {
  plan: PlanUpdateData
  running: boolean
  sessionId?: string
}

/**
 * 区块级渲染器：每个都返回 `ReactNode`，返回 `null` 走默认渲染。`tool` 按工具名替换工具卡的展开详情。
 */
export interface ChatViewRenderers {
  /** 按工具名替换展开后的详情（内置 Web 的专用工具渲染器用它）。 */
  tool?: Record<string, ComponentType<ToolRendererProps>>
  /** 自定义工具调用渲染；返回 null 走默认渲染。 */
  toolCall?: ToolCallRenderer
  /** 自定义用户消息渲染；返回 null 走默认渲染。 */
  userMessage?: (props: UserMessageRendererProps) => ReactNode | null
  /** 自定义助手正文渲染；返回 null 走默认渲染。 */
  assistantText?: (props: AssistantTextRendererProps) => ReactNode | null
  /** 自定义提问卡渲染；返回 null 走默认渲染。 */
  askUserQuestion?: (props: AskUserQuestionRendererProps) => ReactNode | null
  /** 自定义计划面板渲染；返回 null 走默认渲染。 */
  planUpdate?: (props: PlanUpdateRendererProps) => ReactNode | null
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

const ChatCustomizationContext = createContext<ChatViewCustomization | undefined>(undefined)

/** 聊天面板的定制（classNames / components / renderers），叶子组件不用逐层透传。 */
export const ChatCustomizationProvider = ChatCustomizationContext.Provider

export function useChatCustomization(): ChatViewCustomization | undefined {
  return useContext(ChatCustomizationContext)
}

/** 聊天区的自定义区域。 */
export interface ChatViewSlots {
  /** 消息列表上方的自定义区域。 */
  header?: ReactNode
  /** 无消息时的空状态。 */
  emptyState?: ReactNode
  /** 输入框下方的自定义区域。 */
  footer?: ReactNode
}

/** 智能体模式与纯 LLM 模式共用的外观属性。 */
export interface ChatPresentationProps {
  classNames?: ChatViewClassNames
  renderers?: ChatViewRenderers
  slots?: ChatViewSlots
  placeholder?: string
  /** 配色主题，默认浅色。宿主已经在祖先元素上写了 data-theme 时不用传。 */
  theme?: "light" | "dark"
}
