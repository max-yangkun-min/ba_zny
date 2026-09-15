import type {
  AskUserAnswerData,
  ChatMessage,
  ConnectionStatus,
  PostChatFollowup,
} from "@blade-hq/agent-client"
import { chatErrorForDisplay } from "@blade-hq/agent-client"
import { CircleAlert } from "lucide-react"
import { useState, type ReactNode } from "react"
import { X } from "lucide-react"
import { randomId } from "../lib/random-id"
import { QueuePanelAdjacencyContext } from "./queue-panel-adjacency"
import { McpAppMessageContext, type McpAppMessage } from "./McpAppCard"
import { cn } from "../lib/utils"
import { ChatInput } from "./ChatInput"
import { ConnectionBanner } from "./ConnectionBanner"
import { MessageList } from "./MessageList"
import type { TurnNavigationSource } from "../hooks/use-turn-navigation"
import type { ToolCallRenderer } from "./ToolCallBlock"
import type { FollowupInteractionEvent } from "./PostChatFollowupBlock"
import type { ResultFeedback } from "@blade-hq/agent-client"
import { CurrentPlanPanel } from "./PlanUpdateBlock"

export interface ChatViewClassNames {
  root?: string
  banner?: string
  messageList?: string
  chatInput?: string
}

export interface ChatViewRenderers {
  /** 自定义工具调用渲染；返回 null 走默认渲染。 */
  toolCall?: ToolCallRenderer
}

export interface ChatViewSlots {
  /** 消息列表上方的自定义区域。 */
  header?: ReactNode
  /** 无消息时的空状态。 */
  emptyState?: ReactNode
  /** 输入框下方的自定义区域。 */
  footer?: ReactNode
}

/** 两种模式共用的外观属性。 */
export interface ChatPresentationProps {
  classNames?: ChatViewClassNames
  renderers?: ChatViewRenderers
  slots?: ChatViewSlots
  placeholder?: string
  /** 配色主题，默认浅色。宿主已经在祖先元素上写了 data-theme 时不用传。 */
  theme?: "light" | "dark"
}

/** 主题落到聊天根节点上：深色变量挂在 [data-theme="dark"] 上，由它继承给整棵子树。 */
export function themeAttr(theme: ChatPresentationProps["theme"]): "dark" | undefined {
  return theme === "dark" ? "dark" : undefined
}

interface ChatSurfaceProps extends ChatPresentationProps {
  /** follow-up、成果和评分交互；SDK 不绑定任何分析厂商。 */
  onFollowupInteraction?: (event: FollowupInteractionEvent) => void
  connection: ConnectionStatus
  errorMessage: string | null
  messages: ChatMessage[]
  postChatFollowup?: PostChatFollowup | null
  isStreaming: boolean
  isStopping: boolean
  inputText: string
  onInputChange: (value: string) => void
  onSuggestion?: (value: string) => void
  onSend: (text: string) => Promise<boolean>
  onStop: () => void
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionId?: string
  isViewer?: boolean
  resultFeedbackByEntry?: ReadonlyMap<string, ResultFeedback>
  onResultFeedbackSaved?: (feedback: ResultFeedback) => void
  /** 输入框上方的内部区域（纯 LLM 模式的高级设置用）。不传时不渲染任何节点。 */
  beforeInput?: ReactNode
  /** 输入框上方的会话队列面板（智能体模式用）。不传时不渲染任何节点。 */
  queuePanel?: ReactNode
  /**
   * 队列面板此刻是否真的占位（由面板的 `onVisibleChange` 上报）。
   *
   * 不能用 `queuePanel != null` 代替：面板有本地编辑态（编辑到一半、那条等待
   * 消息被服务端拿走时仍留在原地保住草稿），这时它显示但 snapshot 里没有条目，
   * 光看节点是否存在判不出来，输入框上两角就会在面板还开着的时候恢复成圆角。
   */
  queuePanelVisible?: boolean
  /** 仅 Agent 模式启用 Blade 的 update_plan 面板。 */
  showPlanUpdates?: boolean
  /** 仅实时成功的 update_plan 递增；历史 hydration 不得改变。 */
  planRevealRevision?: number
  historyPaging?: {
    hasOlder: boolean
    loading: boolean
    /** Resolves true only when the paging cursor advanced. */
    loadOlder: (beforeCommit?: () => void) => Promise<boolean>
  }
  /** 消息导航的数据源（目录 + 定位）；不传就没有导航轨道。 */
  turnNavigation?: TurnNavigationSource
  /** 连接状态条下方的横幅（回放模式条用）。不传时不渲染任何节点。 */
  banner?: ReactNode
  /**
   * 打字机式显示节流是否还没追平目标全文——调用方需要跟 isStreaming 做
   * `||` 判断输入框"运行中"状态。
   */
  onRevealingChange?: (revealing: boolean) => void
  /** 是否正在回放（演示 / 彩排）而非真正的实时直播——透传给 MessageList。 */
  isReplay?: boolean
}

/**
 * 消息流 + 输入框：智能体模式与纯 LLM 模式共用同一套外观，差别只在谁喂数据。
 *
 * 这里的 DOM 结构受 tests/chat-view-compat.test.tsx 的快照保护——接入方拿
 * .blade-chat-* 类名写了自己的样式，结构一动他们的页面就歪。
 */
export function ChatSurface({
  theme,
  classNames,
  renderers,
  slots,
  placeholder,
  connection,
  errorMessage,
  messages,
  postChatFollowup,
  isStreaming,
  isStopping,
  inputText,
  onInputChange,
  onSuggestion,
  onSend,
  onStop,
  sessionStatus,
  askAnswers,
  onAnswer,
  sessionId,
  isViewer,
  resultFeedbackByEntry,
  onResultFeedbackSaved,
  onFollowupInteraction,
  beforeInput,
  queuePanel,
  queuePanelVisible,
  showPlanUpdates = false,
  planRevealRevision = 0,
  historyPaging,
  turnNavigation,
  banner,
  onRevealingChange,
  isReplay,
}: ChatSurfaceProps) {
  const [pending, setPending] = useState<Array<McpAppMessage & { sessionId: string; id: string }>>([])
  const currentPending = pending.filter((item) => item.sessionId === sessionId)
  const sendWithApps = async (text: string) => {
    const content = [...currentPending.map((item) => `[${item.label}]\n${item.content}`), text].filter(Boolean).join("\n\n")
    const accepted = await onSend(content)
    if (accepted) {
      const sent = new Set(currentPending.map((item) => item.id))
      setPending((items) => items.filter((item) => !sent.has(item.id)))
    }
    return accepted
  }
  return (
    <McpAppMessageContext.Provider value={(message) => {
      if (!sessionId || message.sessionId !== sessionId || isViewer) throw new Error("当前会话不能接收应用消息")
      setPending((items) => [...items, { ...message, sessionId, id: randomId() }])
    }}>
    <div
      data-theme={themeAttr(theme)}
      className={cn(
        "blade-chat flex min-h-0 flex-1 flex-col overflow-hidden",
        classNames?.root,
      )}
    >
      <ConnectionBanner connection={connection} className={classNames?.banner} />
      {banner}
      {/* 出错条的配色由 .blade-chat-error-bar 的 --destructive 变量给，别写死 red-*：
          Tailwind 的 dark: 变体跟的是系统偏好，会和 data-theme 主题打架。 */}
      {errorMessage && (
        <div className="blade-chat-error-bar flex items-start gap-2 border-b px-4 py-3 text-sm">
          <CircleAlert size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
            {chatErrorForDisplay(errorMessage)}
          </span>
        </div>
      )}
      {slots?.header}
      <MessageList
        messages={messages}
        postChatFollowup={postChatFollowup}
        onSuggestion={onSuggestion}
        isStreaming={isStreaming}
        sessionStatus={sessionStatus}
        askAnswers={askAnswers}
        onAnswer={onAnswer}
        toolCallRenderer={renderers?.toolCall}
        hidePlanUpdateTools={showPlanUpdates}
        emptyState={slots?.emptyState}
        className={classNames?.messageList}
        sessionId={sessionId}
        isStopping={isStopping}
        onRevealingChange={onRevealingChange}
        isReplay={isReplay}
        isViewer={isViewer}
        resultFeedbackByEntry={resultFeedbackByEntry}
        onResultFeedbackSaved={onResultFeedbackSaved}
        onFollowupInteraction={onFollowupInteraction}
        historyPaging={historyPaging}
        turnNavigation={turnNavigation}
      />
      {showPlanUpdates ? (
        <CurrentPlanPanel
          messages={messages}
          running={isStreaming}
          revealRevision={planRevealRevision}
          sessionId={sessionId}
          className="border-t border-[hsl(var(--border))]"
        />
      ) : null}
      {beforeInput}
      {/* 面板下两角要不要切平，取决于它下面紧挨着什么——这段由本组件管，
          而面板节点是宿主建好传进来的，所以用 context 递下去。 */}
      <QueuePanelAdjacencyContext.Provider value={currentPending.length === 0}>
        {queuePanel}
      </QueuePanelAdjacencyContext.Provider>
      {currentPending.map((item) => <div key={item.id} style={{ display: "flex", gap: 8, padding: "8px 16px" }}>
        <details style={{ flex: 1, minWidth: 0 }}><summary>{item.label}</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.content}</pre></details>
        <button type="button" aria-label="移除待发送内容" title="移除" onClick={() => setPending((items) => items.filter((other) => other.id !== item.id))}><X size={16} /></button>
      </div>)}
      <ChatInput
        value={inputText}
        onValueChange={onInputChange}
        onSend={sendWithApps}
        hasAttachments={currentPending.length > 0}
        onStop={onStop}
        isStreaming={isStreaming}
        isStopping={isStopping}
        queueWhileRunning={queuePanel != null}
        // 面板占位时输入框上两角改直角，跟它拼成一条完整轮廓；否则面板比输入框
        // 窄，上角的圆弧会从两侧露出来形成尖角。
        //
        // 必须真的**相邻**才算：MCP 应用暂存的内容（`currentPending`）渲染在
        // 面板与输入框之间，两张卡片并不挨着，这时去掉圆角只会让输入框看起来
        // 缺了个角，却没有东西跟它对上。
        mergesWithPanelAbove={
          (queuePanelVisible ?? queuePanel != null) && currentPending.length === 0
        }
        placeholder={placeholder}
        queueKey={sessionId}
        className={classNames?.chatInput}
      />
      {slots?.footer}
    </div>
    </McpAppMessageContext.Provider>
  )
}
