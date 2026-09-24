import { MessageImage } from "./MessageImage"
import type { AskUserAnswerData, ChatMessage, MemoryRefInfo, ToolCallInfo } from "@blade-hq/agent-client"
import {
  collectInlineToolUiCards,
  getFileParts,
  getImageParts,
  getTextContent,
  normalizeMessageContent,
} from "@blade-hq/agent-client/internal"
import {
  BookOpen,
  Bot,
  ChevronRight,
  CircleAlert,
  FileText,
  FilePenLine,
  Globe2,
  Loader2,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { cn } from "../lib/utils"
import { AgentLoopBlock } from "./AgentLoopBlock"
import { MarkdownContent } from "./MarkdownContent"
import { Shimmer } from "./Shimmer"
import { ToolCallBlock } from "./ToolCallBlock"
import type { ChatViewClassNames, ChatViewRenderers } from "./ChatSurface"
import { ToolUiCardView } from "./ToolUiCardView"
import { isPlanUpdateTool, parsePlanUpdate } from "./PlanUpdateBlock"
import { formatToolName } from "./display-utils"

interface Props {
  messages: ChatMessage[]
  isStreaming?: boolean
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  /** 各可见区块的 className 落点；键与元素上的 `blade-chat-*` 锚点一一对应。 */
  classNames?: ChatViewClassNames
  /** 区块级渲染器；返回 null 走默认渲染。 */
  renderers?: ChatViewRenderers
  /** Agent 模式把 update_plan 收口到输入框上方的任务面板；纯 LLM 同名工具照常展示。 */
  hidePlanUpdateTools?: boolean
  /** 会话 id；传给 Markdown 渲染的统一上下文。 */
  sessionId?: string
}

export type TurnDisplayMode = "compact" | "detail"

/** 流式期间显示思考过程；执行完成后不显示“已思考”。 */
function ThinkingBlock({
  reasoning,
  isStreaming,
  className,
}: {
  reasoning: string
  isStreaming: boolean
  className?: string
}) {
  const [open, setOpen] = useState(false)
  if (!isStreaming) return null

  return (
    <div part="thinking" className={cn("blade-chat-thinking ml-4 text-xs", className)}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="group/thinking inline-flex items-center gap-1 text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <Shimmer className="text-xs">正在思考</Shimmer>
        <ChevronRight
          size={14}
          className={cn(
            "shrink-0 opacity-0 transition-[opacity,transform] group-hover/thinking:opacity-100",
            open && "rotate-90 opacity-100",
          )}
        />
      </button>
      {open ? (
        <div className="mt-1.5 whitespace-pre-wrap text-xs leading-[22px] text-[hsl(var(--muted-foreground))]">
          {reasoning}
        </div>
      ) : null}
    </div>
  )
}

function getMessageText(message: ChatMessage): string {
  return getTextContent(normalizeMessageContent(message.content)).trim()
}

function hasRenderableMessageContent(message: ChatMessage) {
  return (
    Boolean(getMessageText(message)) ||
    getImageParts(message.content).length > 0 ||
    getFileParts(message.content).length > 0
  )
}

function getLastContentMessage(messages: readonly ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (hasRenderableMessageContent(messages[index])) return messages[index]
  }
  return null
}

type OrderedMessagePart =
  | { type: "text"; key: string; content: ChatMessage["content"] }
  | { type: "tools"; key: string; toolCalls: ToolCallInfo[] }

// 与 apps/web 的同名同签名函数保持一致：projection blocks 是单条消息内
// part 顺序的唯一来源，不能把整条消息二分类成 text-first/tool-first。
function getOrderedMessageParts(
  message: ChatMessage,
  toolCalls: ToolCallInfo[],
): OrderedMessagePart[] {
  const blocks = message.blocks ?? []
  if (!blocks.some((block) => block.type === "text") ||
      !blocks.some((block) => block.type === "tool_use")) return []
  const toolsById = new Map(toolCalls.map((toolCall) => [toolCall.id, toolCall]))
  const seenToolIds = new Set<string>()
  const parts: OrderedMessagePart[] = []
  for (const [index, block] of blocks.entries()) {
    if (block.type === "text" && block.content != null && block.content !== "") {
      const content = Array.isArray(block.content)
        ? block.content as ChatMessage["content"]
        : String(block.content)
      parts.push({ type: "text", key: `text-${index}`, content })
    }
    if (block.type !== "tool_use" || !block.tool_call_id) continue
    const toolCall = toolsById.get(block.tool_call_id)
    if (!toolCall) continue
    seenToolIds.add(toolCall.id)
    const previous = parts[parts.length - 1]
    if (previous?.type === "tools") previous.toolCalls.push(toolCall)
    else parts.push({ type: "tools", key: `tools-${index}`, toolCalls: [toolCall] })
  }
  const missingTools = toolCalls.filter((toolCall) => !seenToolIds.has(toolCall.id))
  if (seenToolIds.size === 0) return []
  if (missingTools.length > 0) {
    parts.push({ type: "tools", key: "tools-missing", toolCalls: missingTools })
  }
  return parts
}

function findLatestReasoningMessageIndex(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].reasoning) return index
  }
  return -1
}

// 与 apps/web 的同名函数保持一致：运行中也允许用户真实收起执行过程。
export function resolveTurnDisplayMode({
  isStreaming: _isStreaming,
  displayMode,
}: {
  isStreaming: boolean
  displayMode: TurnDisplayMode
}): TurnDisplayMode {
  return displayMode
}

// 与 apps/web 的同名函数保持一致，避免两套聊天界面显示不同耗时。
export function formatExecutionDuration(durationMs: number) {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000))
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return minutes > 0 ? `${minutes}分${seconds}秒` : `${seconds}秒`
}

export function getExecutionDurationMs({
  messages,
  isStreaming,
  now = Date.now(),
}: {
  messages: ChatMessage[]
  isStreaming: boolean
  now?: number
}) {
  const knownDuration = messages.reduce(
    (total, message) => {
      if (typeof message.duration_ms === "number" && message.duration_ms > 0) {
        return total + message.duration_ms
      }
      return (
        total +
        (message.tool_calls ?? []).reduce(
          (toolTotal, toolCall) =>
            toolTotal +
            (typeof toolCall.duration_ms === "number" && toolCall.duration_ms > 0
              ? toolCall.duration_ms
              : 0),
          0,
        )
      )
    },
    0,
  )
  if (!isStreaming) return knownDuration

  const startedAt = messages
    .map((message) => (message.timestamp ? Date.parse(message.timestamp) : Number.NaN))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b)[0]
  if (startedAt === undefined) return knownDuration
  return Math.max(knownDuration, now - startedAt)
}

// 与 apps/web 的同名函数保持一致。
function findLastExceptionalEvent(messages: ChatMessage[]) {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const messageStatus = messages[messageIndex].status
    if (messageStatus === "failed") return { messageIndex, status: "error" as const }
    if (messageStatus === "interrupted") return { messageIndex, status: "cancelled" as const }
    const toolCalls = messages[messageIndex].tool_calls ?? []
    for (let toolIndex = toolCalls.length - 1; toolIndex >= 0; toolIndex -= 1) {
      const status = toolCalls[toolIndex].status
      if (status === "error" || status === "cancelled") {
        return { messageIndex, status }
      }
    }
  }
  return null
}

// 与 apps/web 的同名函数保持一致：只把当前未回答的问题标成等待输入。
function executionSummaryLabel({
  messages,
  isStreaming,
  durationMs,
  sessionStatus,
  askAnswers,
}: {
  messages: ChatMessage[]
  isStreaming: boolean
  durationMs: number
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
}) {
  if (isStreaming) {
    return durationMs > 0
      ? `正在执行 ${formatExecutionDuration(durationMs)}`
      : "正在执行"
  }
  if (
    sessionStatus === "waiting_for_input" &&
    messages.some((message) =>
      (message.tool_calls ?? []).some(
        (toolCall) =>
          formatToolName(toolCall.name) === "AskUserQuestion" &&
          toolCall.status === "awaiting_answer" &&
          !askAnswers?.[toolCall.id],
      ),
    )
  ) {
    return "等待输入"
  }
  const completedLabel = durationMs > 0
    ? `执行完成 ${formatExecutionDuration(durationMs)}`
    : "执行完成"
  const lastExceptionalEvent = findLastExceptionalEvent(messages)
  // 工具/命令执行失败是常态（find 没找到、命令返回非零等），回合摘要不据此改写文案：
  // 摘要只说「跑完了 + 用时」，失败细节留给展开的执行过程。
  // 中断是另一回事——用户主动停下的回合不能显示成正常完成。
  if (lastExceptionalEvent?.status === "cancelled") {
    const recovered = messages
      .slice(lastExceptionalEvent.messageIndex + 1)
      .some(hasRenderableMessageContent)
    return recovered ? `${completedLabel} · 部分步骤未完成` : "执行已中断"
  }
  return completedLabel
}
// 开发者模式之外不需要暴露固定工具类别；常规界面只由行为图标表达差异。
// 与 apps/web 的同名同签名函数保持一致：原始运行时名称不是面向用户的展示名。
function businessToolDisplayName(toolCall: ToolCallInfo) {
  const displayName = toolCall.display_name?.trim() ?? ""
  if (!displayName) return ""
  const rawName = toolCall.name.trim()
  return displayName !== rawName && formatToolName(displayName) !== formatToolName(rawName)
    ? displayName
    : ""
}

function executionToolTypeLabel(toolCall: ToolCallInfo) {
  switch (formatToolName(toolCall.name)) {
    case "WebSearch":
    case "WebFetch":
      return "网络检索"
    case "Bash":
    case "BgBash":
      return "命令执行"
    case "Read":
    case "ReadSkill":
      return "内容读取"
    case "Write":
    case "Edit":
    case "MultiEdit":
      return "文件处理"
    case "Grep":
    case "Glob":
      return "内容搜索"
    case "Agent":
      return "子任务"
    case "search_skills":
      return "技能检索"
    case "get_skill_content":
      return "读取技能"
    case "run_skill_tool":
      return "执行技能"
    default:
      return businessToolDisplayName(toolCall) || "执行步骤"
  }
}

// 与 apps/web 的同名同签名函数保持一致：只展示业务意图，不暴露工具名和 JSON。
function executionToolIntent(toolCall: ToolCallInfo) {
  const normalizedName = formatToolName(toolCall.name)
  let args: Record<string, unknown> | null = null
  try {
    const parsed = JSON.parse(toolCall.arguments)
    args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    args = null
  }
  const getString = (key: string) => {
    const value = args?.[key]
    return typeof value === "string" ? value.trim() : ""
  }
  const explicitIntent =
    getString("description") ||
    getString("_meta_display_name") ||
    getString("display_name") ||
    ""
  if (explicitIntent) return explicitIntent
  if (normalizedName === "search_skills") return getString("query")
  if (normalizedName === "get_skill_content" || normalizedName === "ReadSkill") {
    return getString("skill_name") || getString("skill")
  }
  if (normalizedName === "FinishTask") return getString("title")
  return ""
}
function ExecutionToolRow({
  toolCall,
  className,
}: {
  toolCall: ToolCallInfo
  className?: string
}) {
  const normalizedName = formatToolName(toolCall.name)
  const typeLabel = executionToolTypeLabel(toolCall)
  const intent = executionToolIntent(toolCall)
  const label = intent ? `${typeLabel}：${intent}` : typeLabel
  const failed = toolCall.status === "error" || toolCall.status === "cancelled"
  const iconClass = cn(
    "size-3.5 shrink-0",
    failed ? "text-red-500" : "text-[hsl(var(--muted-foreground))]",
  )
  const icon = toolCall.status === "pending"
    ? <Loader2 className={cn(iconClass, "animate-spin")} aria-hidden="true" />
    : toolCall.status === "error"
      ? <CircleAlert className={iconClass} aria-hidden="true" />
      : toolCall.status === "cancelled"
        ? <X className={iconClass} aria-hidden="true" />
        : normalizedName === "WebSearch" || normalizedName === "WebFetch"
          ? <Globe2 className={iconClass} aria-hidden="true" />
          : normalizedName === "Bash" || normalizedName === "BgBash"
            ? <Terminal className={iconClass} aria-hidden="true" />
            : normalizedName === "Write" || normalizedName === "Edit" || normalizedName === "MultiEdit"
              ? <FilePenLine className={iconClass} aria-hidden="true" />
              : normalizedName === "Read" || normalizedName === "ReadSkill" || normalizedName === "get_skill_content"
                ? <BookOpen className={iconClass} aria-hidden="true" />
                : normalizedName === "Grep" || normalizedName === "Glob" || normalizedName === "search_skills"
                  ? <Search className={iconClass} aria-hidden="true" />
                  : normalizedName === "Agent"
                    ? <Bot className={iconClass} aria-hidden="true" />
                    : <Wrench className={iconClass} aria-hidden="true" />
  const rowClassName = cn(
    "flex min-w-0 items-center gap-1 min-h-7 text-xs leading-5",
    failed ? "text-red-500" : "text-[hsl(var(--muted-foreground))]",
  )
  return (
    <div
      data-testid="execution-tool-intent"
      part="tool-row"
      className={cn(rowClassName, "blade-chat-tool-row", className)}
      title={label}
    >
      {icon}
      <span className="min-w-0 truncate">{label}</span>
    </div>
  )
}

/** 一轮助手回复：执行过程默认折叠，最终正文始终显示在摘要下方。 */
export function AssistantTurnBlock({
  messages,
  isStreaming = false,
  askAnswers,
  onAnswer,
  sessionStatus,
  classNames,
  renderers,
  hidePlanUpdateTools = false,
  sessionId,
}: Props) {
  const shouldHideToolCall = (message: ChatMessage, toolCall: ToolCallInfo) => {
    if (
      !hidePlanUpdateTools ||
      !isPlanUpdateTool(toolCall) ||
      parsePlanUpdate(toolCall.arguments) === null
    ) {
      return false
    }
    return toolCall.status === "done" ||
      (toolCall.status === "pending" && message.status === "streaming")
  }
  const hasInterrupted = messages.some((message) => message.status === "interrupted")
  const hasFailedWithoutContent = messages.some(
    (message) => message.status === "failed" && !hasRenderableMessageContent(message),
  )
  const finalMessage = getLastContentMessage(messages)
  const turnToolCalls = messages.flatMap((message) => message.tool_calls ?? [])
  const finalOrderedParts = finalMessage
    ? getOrderedMessageParts(
        finalMessage,
        (finalMessage.tool_calls ?? []).filter(
          (toolCall) =>
            formatToolName(toolCall.name) !== "AskUserQuestion" &&
            !shouldHideToolCall(finalMessage, toolCall),
        ),
      )
    : []
  const hasExecutionProcess = messages.some(
    (message) =>
      message.reasoning ||
      (message.tool_calls ?? []).some((toolCall) => !shouldHideToolCall(message, toolCall)),
  )
  const latestReasoningIndex = isStreaming
    ? findLatestReasoningMessageIndex(messages)
    : -1
  const hasActionableToolCall = messages.some(
    (message) =>
      message.status === "failed" ||
      message.status === "interrupted" ||
      (message.tool_calls ?? []).some(
        (toolCall) =>
          !shouldHideToolCall(message, toolCall) &&
          (toolCall.status === "error" || toolCall.status === "cancelled"),
      ),
  )
  const questionToolCalls = messages.flatMap((message) =>
    (message.tool_calls ?? []).filter(
      (toolCall) => formatToolName(toolCall.name) === "AskUserQuestion",
    ),
  )
  const activeQuestionId = questionToolCalls.filter((toolCall) => toolCall.status === "pending").at(-1)?.id
  const [displayMode, setDisplayMode] = useState<TurnDisplayMode>(
    () => (isStreaming || hasActionableToolCall ? "detail" : "compact"),
  )
  const userSelectedDisplayModeRef = useRef(false)
  const wasStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (
      wasStreamingRef.current &&
      !isStreaming &&
      !userSelectedDisplayModeRef.current
    ) {
      setDisplayMode(hasActionableToolCall ? "detail" : "compact")
    }
    wasStreamingRef.current = isStreaming
  }, [hasActionableToolCall, isStreaming])
  const effectiveMode = resolveTurnDisplayMode({ isStreaming, displayMode })
  const executionDurationMs = getExecutionDurationMs({ messages, isStreaming })
  const [clock, setClock] = useState(() => Date.now())
  const hasLiveStartTime = messages.some(
    (message) => message.timestamp != null && Number.isFinite(Date.parse(message.timestamp)),
  )
  useEffect(() => {
    // Without a timestamp there is no live duration to update. Avoid keeping an
    // interval alive for synthetic/optimistic rows, which also makes fake-timer
    // tests and short-lived streaming placeholders deterministic.
    if (!isStreaming || !hasLiveStartTime) return
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasLiveStartTime, isStreaming])
  const liveExecutionDurationMs = isStreaming
    ? getExecutionDurationMs({ messages, isStreaming, now: clock })
    : executionDurationMs
  const memoryRefs = collectMemoryRefs(messages)
  // MCP App inline 卡片：判定（实例、守卫、可见性）统一走 agent-client 共享层，
  // 与 apps/web 消息流看到的是同一批卡片；preview 卡片不进消息流。
  const inlineToolUiCards = collectInlineToolUiCards(messages)

  if (!hasExecutionProcess) {
    return (
      <div
        aria-busy={isStreaming || undefined}
        part="assistant-turn"
        className={cn("blade-chat-assistant-turn flex flex-col gap-3", classNames?.assistantTurn)}
      >
        {memoryRefs.length > 0 ? (
          <MemoryRefsHint refs={memoryRefs} className={classNames?.memoryRefs} />
        ) : null}
        {hasInterrupted && (
          <div className="ml-4 w-fit rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
            已中断
          </div>
        )}
        {hasFailedWithoutContent && (
          <div className="ml-4 w-fit rounded-full border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-[10px] font-medium text-red-400">
            生成失败
          </div>
        )}
        {messages.map((message, index) => {
          return hasRenderableMessageContent(message) ? (
            <div
              key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
              className="flex flex-col gap-3"
            >
              <AssistantMessageContent
                message={message}
                sessionId={sessionId}
                streaming={isStreaming && index === messages.length - 1}
                classNames={classNames}
                renderers={renderers}
              />
            </div>
          ) : null
        })}
        {inlineToolUiCards.length > 0 ? (
          <div className="flex flex-col gap-3">
            {inlineToolUiCards.map((entry) => (
              <ToolUiCardView key={entry.key} card={entry.card} sessionId={sessionId} />
            ))}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div
      aria-busy={isStreaming || undefined}
      part="assistant-turn"
      className={cn("blade-chat-assistant-turn flex flex-col gap-3", classNames?.assistantTurn)}
    >
      {memoryRefs.length > 0 ? (
          <MemoryRefsHint refs={memoryRefs} className={classNames?.memoryRefs} />
        ) : null}
      {hasInterrupted && (
        <div className="ml-4 w-fit rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[10px] font-medium uppercase tracking-[0.12em] text-amber-300">
          已中断
        </div>
      )}
      {hasFailedWithoutContent && (
        <div className="ml-4 w-fit rounded-full border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-[10px] font-medium text-red-400">
          生成失败
        </div>
      )}
      <div className="flex w-full items-start gap-2.5">
        <span
          className="grid size-[30px] shrink-0 place-items-center rounded-full bg-[hsl(var(--muted)/0.55)] text-[hsl(var(--foreground))]"
          aria-hidden="true"
        >
          <Bot size={16} />
        </span>
        <div className="min-w-0 flex-1 pt-0.5">
          <button
            type="button"
            onClick={() => {
              userSelectedDisplayModeRef.current = true
              setDisplayMode(displayMode === "detail" ? "compact" : "detail")
            }}
            aria-expanded={effectiveMode === "detail"}
            aria-label={effectiveMode === "detail" ? "收起执行过程" : "展开执行过程"}
            data-testid="assistant-execution-summary"
            className="inline-flex min-w-0 max-w-full select-none items-center gap-1 bg-transparent p-0 text-left text-xs leading-[22px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
          >
            <span className="min-w-0 truncate">
              {executionSummaryLabel({
                messages,
                isStreaming,
                durationMs: liveExecutionDurationMs,
                sessionStatus,
                askAnswers,
              })}
            </span>
            <ChevronRight
              size={14}
              // 260ms + cubic-bezier(0.25,0.1,0.25,1) 是 apps/web 那份同名组件的动效 token
              // 数值（packages/ui 的 tokens.css 中 --motion-duration-base / --motion-ease-enter）。
              // 这个包是独立发布的 SDK，没有内部 app 的 CSS 变量可用，只能保持数值同步、
              // 各自写字面量——两处实现要一起改，不能只改一边。
              style={{ transitionDuration: "260ms", transitionTimingFunction: "cubic-bezier(0.25, 0.1, 0.25, 1)" }}
              className={cn(
                "shrink-0 transition-transform",
                effectiveMode === "detail" && "rotate-90",
              )}
              aria-hidden="true"
            />
          </button>
          <div className="mt-3 h-px w-full bg-[hsl(var(--border)/0.75)]" />
        </div>
      </div>
      {effectiveMode === "detail" ? (
        <div className="ml-10 flex flex-col gap-1">
          {messages.map((message, index) => {
            const isLast = index === messages.length - 1
            const streamingThis = isStreaming && isLast
            const text = getMessageText(message)
            const toolCalls = (message.tool_calls ?? []).filter(
              (toolCall) =>
                formatToolName(toolCall.name) !== "AskUserQuestion" &&
                !shouldHideToolCall(message, toolCall),
            )
            const orderedParts = getOrderedMessageParts(message, toolCalls)
            const showReasoning =
              !!message.reasoning && isStreaming && index === latestReasoningIndex
            const messageToolUiCards = collectInlineToolUiCards([message])

            return (
              <div
                key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
                className="flex flex-col gap-1"
              >
                {showReasoning && message.reasoning ? (
                  <ThinkingBlock
                    reasoning={message.reasoning}
                    isStreaming={streamingThis && !text}
                    className={classNames?.thinking}
                  />
                ) : null}
                {orderedParts.length > 0 ? orderedParts.map((part) =>
                  part.type === "text" ? (
                    <AssistantMessageContent
                      key={part.key}
                      message={{ ...message, content: part.content, tool_calls: turnToolCalls }}
                      sessionId={sessionId}
                      streaming={streamingThis}
                      compact
                      classNames={classNames}
                      renderers={renderers}
                    />
                  ) : (
                    <div key={part.key} className="flex flex-col gap-1">
                      {part.toolCalls.map((toolCall) => {
                        const custom = renderers?.toolCall?.(toolCall)
                        return custom !== null && custom !== undefined ? (
                          <div key={toolCall.id}>{custom}</div>
                        ) : formatToolName(toolCall.name) === "Agent" ? (
                          <AgentLoopBlock key={toolCall.id} toolCall={toolCall} className={classNames?.agentLoop} />
                        ) : (
                          <ExecutionToolRow
                            key={toolCall.id}
                            toolCall={toolCall}
                            className={classNames?.toolRow}
                          />
                        )
                      })}
                    </div>
                  ),
                ) : hasRenderableMessageContent(message) && message !== finalMessage ? (
                  <AssistantMessageContent
                    message={message}
                    sessionId={sessionId}
                    streaming={streamingThis}
                    compact
                    classNames={classNames}
                    renderers={renderers}
                  />
                ) : null}
                {orderedParts.length === 0 && toolCalls.length > 0 ? (
                  <div className="flex flex-col gap-1">
                    {toolCalls.map((toolCall) => {
                      const custom = renderers?.toolCall?.(toolCall)
                      return custom !== null && custom !== undefined ? (
                        <div key={toolCall.id}>{custom}</div>
                      ) : formatToolName(toolCall.name) === "Agent" ? (
                        <AgentLoopBlock key={toolCall.id} toolCall={toolCall} className={classNames?.agentLoop} />
                      ) : (
                        <ExecutionToolRow
                          key={toolCall.id}
                          toolCall={toolCall}
                          className={classNames?.toolRow}
                        />
                      )
                    })}
                  </div>
                ) : null}
                {messageToolUiCards.map((entry) => (
                  <ToolUiCardView key={entry.key} card={entry.card} sessionId={sessionId} />
                ))}
              </div>
            )
          })}
        </div>
      ) : null}
      {effectiveMode === "compact" && inlineToolUiCards.length > 0 ? (
        <div className="ml-10 flex flex-col gap-3">
          {inlineToolUiCards.map((entry) => (
            <ToolUiCardView key={entry.key} card={entry.card} sessionId={sessionId} />
          ))}
        </div>
      ) : null}
      {finalMessage &&
      (effectiveMode === "compact" || finalOrderedParts.length === 0) ? (
        <div className="ml-10">
          <AssistantMessageContent
            message={finalMessage}
            sessionId={sessionId}
            streaming={isStreaming && finalMessage === messages[messages.length - 1]}
            classNames={classNames}
            renderers={renderers}
          />
        </div>
      ) : null}
      {questionToolCalls.map((toolCall) => (
        <ToolCallBlock
          key={toolCall.id}
          toolCall={toolCall}
          answerData={askAnswers?.[toolCall.id]}
          onAnswer={onAnswer}
          answered={sessionStatus !== "waiting_for_input"}
          sessionStatus={sessionStatus}
          isActiveQuestion={toolCall.id === activeQuestionId}
          classNames={classNames}
          renderers={renderers}
        />
      ))}
    </div>
  )
}

export function collectMemoryRefs(messages: ChatMessage[]): MemoryRefInfo[] {
  const refs = new Map<number, MemoryRefInfo>()
  for (const message of messages) {
    for (const ref of message.memory_refs ?? []) if (!refs.has(ref.id)) refs.set(ref.id, ref)
  }
  return [...refs.values()]
}

export function MemoryRefsHint({ refs, className }: { refs: MemoryRefInfo[]; className?: string }) {
  const [expanded, setExpanded] = useState(false)
  const label = refs.some((ref) => ref.skill_name) ? "参考了该技能的历史经验" : "参考了历史经验"
  return (
    <div part="memory-refs" className={cn("blade-chat-memory-refs ml-1 w-full max-w-[680px]", className)}>
      <button type="button" onClick={() => setExpanded((value) => !value)} className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[hsl(var(--primary)/0.22)] bg-[hsl(var(--primary)/0.07)] px-3 text-xs font-medium text-[hsl(var(--primary))]">
        <BookOpen size={12} /><span>{label}（{refs.length}）</span><ChevronRight size={10} className={cn("transition-transform", expanded && "rotate-90")} />
      </button>
      {expanded ? <div className="mt-2 flex flex-col gap-2 rounded-xl border border-[hsl(var(--border)/0.8)] bg-[hsl(var(--muted)/0.28)] p-2.5">
        {refs.map((ref) => <div key={ref.id} className="rounded-lg border border-[hsl(var(--border)/0.55)] bg-[hsl(var(--background)/0.72)] px-3 py-2.5 text-xs"><p className="line-clamp-2 break-words leading-5">{ref.content_preview}</p>{ref.skill_name ? <span className="mt-1 inline-flex text-[10px] text-[hsl(var(--primary))]">{ref.skill_name}</span> : null}</div>)}
      </div> : null}
    </div>
  )
}

function AssistantMessageContent({
  message,
  sessionId,
  streaming,
  compact = false,
  classNames,
  renderers,
}: {
  message: ChatMessage
  sessionId?: string
  streaming: boolean
  compact?: boolean
  classNames?: ChatViewClassNames
  renderers?: ChatViewRenderers
}) {
  const text = getMessageText(message)
  const imageParts = getImageParts(message.content)
  const fileParts = getFileParts(message.content)
  const failed = message.status === "failed"
  const failedBadge = failed ? (
    <div className="w-fit rounded-full border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-[10px] font-medium text-red-400">
      生成失败
    </div>
  ) : null
  const customText =
    text ? renderers?.assistantText?.({ message, streaming, compact, sessionId }) : undefined
  const textContent = text ? (
    customText ?? (
      <div
        part="assistant-text"
        className={cn(
          "blade-chat-assistant-text",
          compact
            ? "text-xs leading-[22px] text-[hsl(var(--foreground))]"
            : "text-[15px] leading-8 text-[hsl(var(--foreground))]",
          classNames?.assistantText,
        )}
      >
        <MarkdownContent
          mode={streaming ? "streaming" : "static"}
          className="blade-chat-prose"
          sessionId={sessionId}
        >
          {text}
        </MarkdownContent>
      </div>
    )
  ) : null

  if (imageParts.length === 0 && fileParts.length === 0) {
    if (!failed) return textContent
    return failedBadge || textContent ? (
      <div className="flex flex-col gap-2">
        {failedBadge}
        {textContent}
      </div>
    ) : null
  }

  return (
    <div className="flex flex-col gap-3">
      {failedBadge}
      {imageParts.length > 0 ? (
        <div className="grid gap-2">
          {imageParts.map((part) => (
            <MessageImage
              key={part.image_url.url}
              src={part.image_url.url}
                width={part.image_url.width}
                height={part.image_url.height}
              alt="消息附件"
              className="max-h-72 rounded-xl border border-[hsl(var(--border))] object-cover"
            />
          ))}
        </div>
      ) : null}
      {fileParts.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {fileParts.map((part) => (
            <div
              key={`${part.name}-${part.data.slice(0, 32)}`}
              part="file-card"
              className={cn(
                "blade-chat-file-card flex min-w-0 items-center gap-1.5 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.3)] px-2.5 py-1.5 text-xs text-[hsl(var(--muted-foreground))]",
                classNames?.fileCard,
              )}
              title={part.name}
            >
              <FileText size={12} className="blade-chat-file-card-icon shrink-0" />
              <span className="blade-chat-file-card-name max-w-56 truncate">{part.name}</span>
            </div>
          ))}
        </div>
      ) : null}
      {textContent}
    </div>
  )
}
