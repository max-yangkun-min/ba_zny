/**
 * 聊天环境（第一方内部）：内置 Web 需要、`<blade-chat>` 不需要的能力。每一项都可选，
 * 缺省时走轻量实现——重依赖（虚拟列表、代码高亮、mermaid、streamdown、富输入）因此只在
 * 注入它们的宿主里出现，不会进 blade-agent.js。
 *
 * hook 形式的注入点必须是稳定引用（模块常量），组件会无条件调用它们。
 */
import type {
  PostChatFollowup,
  ResultFeedback,
  SessionInfo,
  ToolCallInfo,
  ToolUiCard,
  TurnProjection,
} from "@blade-hq/agent-client/internal"
import type { PlanAgentActions } from "../plan/presentation"
import type { AskUserAnswerData } from "../AskUserQuestionBlock"
import type { ComposerProps } from "../customization"
import { type ComponentPropsWithoutRef, type ComponentType, createContext, type ReactNode, useContext, useMemo } from "react"
import { useSessionHandle } from "./session-source"
import type { CodeBlockOverrides } from "../../components/markdown"

export type ChatRenderMode = "normal" | "lite" | "developer"

/** `@tanstack/react-virtual` 的 `useVirtualizer` 里消息列表用到的那一部分。 */
export interface ChatVirtualItem {
  key: string | number | bigint
  index: number
  start: number
  size: number
}
export interface ChatVirtualizer {
  getVirtualItems(): ChatVirtualItem[]
  getTotalSize(): number
  measureElement(element: Element | null): void
  scrollToIndex(index: number, options?: { align?: "start" | "center" | "end" | "auto" }): void
  getOffsetForIndex(index: number, align?: "start" | "center" | "end" | "auto"): readonly [number, string] | undefined
}
export interface ChatVirtualizerOptions {
  count: number
  getScrollElement: () => Element | null
  getItemKey: (index: number) => string | number
  estimateSize: (index: number) => number
  overscan?: number
  scrollMargin?: number
  /** 测量变化回调；`sync` 为 false 表示异步测量结果（不是用户滚动引起的）。 */
  onChange?: (instance: ChatVirtualizer, sync: boolean) => void
}
export type UseChatVirtualizer = (options: ChatVirtualizerOptions) => ChatVirtualizer

export type ChatCodeProps = ComponentPropsWithoutRef<"code"> & { "data-block-offset"?: number }

/** 开发者视图（只在内置 Web 注入）：按投影原样展示每一轮。 */
export interface DeveloperMessageListProps {
  sessionId: string
  turns: TurnProjection[]
  isViewer: boolean
  isLoadingHistory: boolean
  isStreaming?: boolean
  sessionStatus?: string
  postChatFollowup?: PostChatFollowup | null
  resultFeedbackByEntry?: ReadonlyMap<string, ResultFeedback>
  onResultFeedbackSaved?: (feedback: ResultFeedback) => void
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  onLoadOlder?: (beforeCommit?: () => void) => Promise<boolean>
  isLoadingOlder?: boolean
  historyLoadRevision?: number
  isStopping?: boolean
  onRevealingChange?: (revealing: boolean) => void
  isReplay?: boolean
}

export interface ChatEnvironment {
  /** 当前渲染模式；不注入时是普通模式。 */
  renderMode?: ChatRenderMode
  /** 是否在技能列表与 `/` 搜索中显示系统内置技能（与会话是否切到轨迹视图解耦）。 */
  includeBuiltinSkills?: boolean
  /** 开发者视图；不注入时开发者模式按普通模式显示。 */
  DeveloperMessageList?: ComponentType<DeveloperMessageListProps>
  /** 默认输入框（内置 Web 注入富输入）；不注入时用轻输入。 */
  Composer?: ComponentType<ComposerProps>
  /** 虚拟列表；不注入时消息全部按常驻行渲染。 */
  useVirtualizer?: UseChatVirtualizer
  /** 代码高亮（返回 null 时按纯文本显示）。 */
  useHighlightedCode?: (code: string, language: string | null | undefined) => { highlightedHtml: string | null }
  /** Markdown 里 `code` 元素的渲染（内置 Web 用它渲染业务卡片与高亮）。 */
  MarkdownCode?: ComponentType<ChatCodeProps>
  /** Markdown 里按语言整体替换的代码块（如 mermaid）。 */
  markdownCodeBlocks?: CodeBlockOverrides
  /** 思考过程的 Markdown 渲染；不注入时用普通 Markdown。 */
  ReasoningMarkdown?: ComponentType<{ children: string; className?: string }>
  /** 消息里 tool_ui 卡片（MCP 应用、工具界面）的渲染；不注入时用 SDK 的 ToolUiCardView。 */
  ToolUiCard?: ComponentType<{ card: ToolUiCard; sessionId: string }>
  /** 会话详情（标题、方案等）；不注入时只用会话状态里的字段。 */
  useSessionDetail?: (sessionId: string | null | undefined) => SessionInfo | null | undefined
  /** 用户是否关闭了任务进度面板。 */
  useHideTodo?: () => boolean
  /** 普通提示（成功 / 失败 / 说明）；不注入时只打日志。 */
  notify?: (kind: ChatNoticeKind, message: string, options?: ChatNoticeOptions) => void

  /** 打开工具界面卡片的预览页签。 */
  openToolPreview?: (target: { sessionId: string; toolCall: ToolCallInfo; card: ToolUiCard; title: string }) => void
  /** 打开宿主自己的任务详情。 */
  openBoardTask?: (projectId: number, taskId: string) => void
  /** 打开「计划」侧栏。 */
  openPlanPanel?: (sessionId: string) => void
  /** Optional, session-scoped execution lookup and authorized read-only opener. */
  getPlanAgentActions?: (sessionId: string) => PlanAgentActions | undefined
  /** 在沙盒浏览器里打开链接（本机地址）。 */
  openInSandboxBrowser?: (sessionId: string, url: string) => void
  /** 把文字放进输入框（跟进建议等）；`separate` 为 true 时另起一段。不注入时走 `AgentSession.insertText`。 */
  appendToComposer?: (sessionId: string, text: string, separate?: boolean) => void
  /** 把一段待发送的上下文放进输入框（MCP 应用消息）；不注入时走 `AgentSession.attach`。 */
  addComposerContext?: (sessionId: string, context: { label: string; content: string }) => void
  /** 记忆页链接；不注入时记忆引用不显示跳转。 */
  memoriesHref?: string
}

const EMPTY_ENVIRONMENT: ChatEnvironment = {}
const ChatEnvironmentContext = createContext<ChatEnvironment>(EMPTY_ENVIRONMENT)

export function ChatEnvironmentProvider({ value, children }: { value: ChatEnvironment; children: ReactNode }) {
  return <ChatEnvironmentContext.Provider value={value}>{children}</ChatEnvironmentContext.Provider>
}

export function useChatEnvironment(): ChatEnvironment {
  return useContext(ChatEnvironmentContext)
}

const NO_HIGHLIGHT = { highlightedHtml: null }
function usePlainCode(): { highlightedHtml: string | null } {
  return NO_HIGHLIGHT
}

/** 代码高亮：注入时用注入的实现，否则纯文本。 */
export function useHighlightedCode(code: string, language: string | null | undefined) {
  const use = useChatEnvironment().useHighlightedCode ?? usePlainCode
  return use(code, language)
}

function useNoDetail(): SessionInfo | null {
  return null
}

export function useChatSessionDetail(sessionId: string | null | undefined): SessionInfo | null | undefined {
  const use = useChatEnvironment().useSessionDetail ?? useNoDetail
  return use(sessionId)
}

function useShowTodo(): boolean {
  return false
}

export function useHideTodo(): boolean {
  const use = useChatEnvironment().useHideTodo ?? useShowTodo
  return use()
}

export function useChatRenderMode(): ChatRenderMode {
  return useChatEnvironment().renderMode ?? "normal"
}

export type ChatNoticeKind = "success" | "error" | "info"
export interface ChatNoticeOptions {
  description?: string
  duration?: number
}

export function notifyChat(
  environment: ChatEnvironment,
  kind: ChatNoticeKind,
  message: string,
  options?: ChatNoticeOptions,
): void {
  if (environment.notify) environment.notify(kind, message, options)
  else if (kind === "error") console.error(message)
}

/**
 * 往输入框里放东西（跟进建议、MCP 应用消息）。内置 Web 注入自己的输入框桥接；否则走
 * `AgentSession.insertText` / `attach`，由聊天面板的输入框接住——两种宿主同一条路径。
 */
export function useComposerBridge(sessionId: string | null | undefined) {
  const environment = useChatEnvironment()
  const session = useSessionHandle(sessionId)
  return useMemo(
    () => ({
      appendText(text: string, separate = false) {
        if (!sessionId) return
        if (environment.appendToComposer) environment.appendToComposer(sessionId, text, separate)
        else session?.insertText(separate ? `\n\n${text}` : text)
      },
      addContext(context: { label: string; content: string }) {
        if (!sessionId) return
        if (environment.addComposerContext) environment.addComposerContext(sessionId, context)
        else session?.attach(context.label, context.content)
      },
    }),
    [environment, session, sessionId],
  )
}

const NO_VIRTUAL_ITEMS: ChatVirtualItem[] = []
const NO_VIRTUALIZER: ChatVirtualizer = {
  getVirtualItems: () => NO_VIRTUAL_ITEMS,
  getTotalSize: () => 0,
  measureElement: () => {},
  scrollToIndex: () => {},
  getOffsetForIndex: () => undefined,
}
function useNoVirtualizer(): ChatVirtualizer {
  return NO_VIRTUALIZER
}

/**
 * 虚拟列表：注入了就用，没注入时返回空实现，`enabled` 为 false——调用方据此把全部行按常驻行渲染。
 */
export function useChatVirtualizer(options: ChatVirtualizerOptions): { virtualizer: ChatVirtualizer; enabled: boolean } {
  const injected = useChatEnvironment().useVirtualizer
  const use = injected ?? useNoVirtualizer
  const virtualizer = use(options)
  return { virtualizer, enabled: Boolean(injected) }
}
