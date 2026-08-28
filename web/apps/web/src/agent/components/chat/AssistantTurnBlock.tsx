import {
  ArrowUpRight,
  BookOpen,
  Bot,
  CircleAlert,
  ChevronRight,
  FilePenLine,
  Globe2,
  Loader2,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react"
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { getSocket } from "../../api/socket"
import { buildCitationsFromToolCalls } from "../../lib/citations"
import { getFileParts, getImageParts, getTextContent, normalizeMessageContent } from "../../lib/chat"
import { isUiMeta } from "../../lib/ui-meta"
import { cn } from "../../lib/utils"
import { MEMORIES_ROUTE } from "../../routes"
import type { ChatMessage, MemoryRefInfo, ToolCallInfo } from "../../schemas/message"
import { isWorkflowRunToolName, useChatStore } from "../../stores/chat-store"
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
  ThinkingBadge,
} from "../ai-elements/reasoning"
import { CardContext, type CardContextValue } from "../card/CardContext"
import { MarkdownContent } from "../markdown/MarkdownContent"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { FileDeliveryCards } from "./FileDeliveryCards"
import { MessageActions } from "./MessageActions"
import { MessageFileAttachmentList } from "./MessageFileAttachmentList"
import { isPlanUpdateTool } from "./PlanUpdateBlock"
import { ResourceIframe } from "./ResourceIframe"
import { ToolCallBlock, ToolFilePreviewAction, ToolPreviewAction } from "./ToolCallBlock"
import { WorkflowRunBlock } from "./WorkflowRunBlock"
import type { ChatViewCustomization } from "./customization"
import { collectMemoryRefs } from "@blade-hq/agent-react"
import { findLatestReasoningMessageIndex } from "./reasoning-visibility"
import {
  extractToolFilePath,
  formatToolName,
} from "./display-utils"
import {
  collectTurnMessages,
  getPersistentAskUserQuestions,
  toolCallAnswered,
} from "./assistant-turn-questions"
import { useRenderModeStore } from "../../../stores/render-mode-store"

export { collectTurnMessages, getPersistentAskUserQuestions } from "./assistant-turn-questions"

interface Props {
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

export type TurnDisplayMode = "compact" | "detail"

const EMPTY_MESSAGES: ChatMessage[] = []

const EMPTY_AGENT_LOOPS: Record<string, { toolCallId: string; workflowRunId?: string }> = {}

// The message list virtualizer may unmount old turns. Keep the user's choice
// for the lifetime of this page without making it a global preference.
const turnDisplayModeMemory = new Map<string, TurnDisplayMode>()

// 暂时隐藏轮次底部的文件交付卡片；保留组件，待交互方案优化后恢复。
const SHOW_FILE_DELIVERY_CARDS = false

// 与豆包一致：运行中默认展开，完成后默认收起；失败仍默认展开供用户定位。
export function defaultTurnDisplayMode({
  forceExpanded,
  hasActionableToolCall,
  isStreaming,
}: {
  forceExpanded: boolean
  hasActionableToolCall: boolean
  isStreaming: boolean
}): TurnDisplayMode {
  return forceExpanded || hasActionableToolCall || isStreaming ? "detail" : "compact"
}

// 与 packages/agent-react 的同名同签名函数保持一致；这里不从 SDK 根入口导出内部语义。
export function resolveTurnDisplayMode({
  isStreaming: _isStreaming,
  displayMode,
}: {
  isStreaming: boolean
  displayMode: TurnDisplayMode
}): TurnDisplayMode {
  return displayMode
}

// 与 packages/agent-react 的同名同签名函数保持一致，避免两套聊天界面显示不同耗时。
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

// 与 packages/agent-react 的同名同签名函数保持一致。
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

// 与 packages/agent-react 的同名同签名函数保持一致：只把当前未回答的问题标成等待输入。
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
  if (lastExceptionalEvent) {
    const recovered = messages
      .slice(lastExceptionalEvent.messageIndex + 1)
      .some(hasRenderableMessageContent)
    if (lastExceptionalEvent.status === "error") {
      return recovered ? `${completedLabel} · 部分步骤失败` : "执行失败"
    }
    return recovered ? `${completedLabel} · 部分步骤未完成` : "执行已中断"
  }
  return completedLabel
}

function getMessageText(message: ChatMessage) {
  return typeof message.content === "string"
    ? message.content.trim()
    : message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("")
        .trim()
}

type OrderedMessagePart =
  | { type: "text"; key: string; content: ChatMessage["content"] }
  | { type: "tools"; key: string; toolCalls: ToolCallInfo[] }

// 与 packages/agent-react 的同名同签名函数保持一致：projection blocks 是
// 单条消息内 part 顺序的唯一来源，不能把整条消息二分类成 text-first/tool-first。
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

function hasRenderableMessageContent(message: ChatMessage) {
  return (
    Boolean(getMessageText(message)) ||
    getImageParts(message.content).length > 0 ||
    getFileParts(message.content).length > 0
  )
}

function getLastContentMessage(messages: ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (hasRenderableMessageContent(messages[index])) {
      return messages[index]
    }
  }
  return null
}

function getInlineResourceBlocks(messages: ChatMessage[]) {
  return messages.flatMap((message) =>
    (message.blocks ?? []).flatMap((block, index) =>
      block.type === "tool_ui" &&
      block.tool_call_id &&
      isUiMeta(block.content) &&
      block.content.target === "inline"
        ? [
            {
              key: `${message.entry_id ?? message.timestamp ?? "message"}-${block.tool_call_id}-${index}`,
              toolCallId: block.tool_call_id,
              ui: block.content,
            },
          ]
        : [],
    ),
  )
}

function getPreviewToolCalls(messages: ChatMessage[]) {
  return messages.flatMap((message) =>
    (message.blocks ?? []).flatMap((block, index) => {
      if (
        block.type !== "tool_ui" ||
        !block.tool_call_id ||
        !isUiMeta(block.content) ||
        block.content.target !== "preview"
      ) {
        return []
      }
      const toolCall = (message.tool_calls ?? []).find(
        (candidate) => candidate.id === block.tool_call_id,
      )
      return toolCall
        ? [
            {
              key: `${message.entry_id ?? message.timestamp ?? "message"}-${block.tool_call_id}-${index}`,
              toolCall,
              turnBlocks: message.blocks,
            },
          ]
        : []
    }),
  )
}

function getSuccessfulFileOutputToolCalls(toolCalls: ToolCallInfo[]) {
  const outputsByPath = new Map<string, ToolCallInfo>()
  for (const toolCall of toolCalls) {
    const toolName = formatToolName(toolCall.name)
    if (
      (toolName !== "Write" && toolName !== "Edit" && toolName !== "MultiEdit") ||
      toolCall.status !== "done"
    ) continue
    const filePath = extractToolFilePath(toolCall)
    if (filePath) outputsByPath.set(filePath, toolCall)
  }
  return [...outputsByPath.values()]
}

type ToolRenderItem =
  | { key: string; kind: "single"; toolCall: ToolCallInfo }
  | { key: string; kind: "read_group"; toolCalls: ToolCallInfo[] }

function groupDetailedToolCalls(toolCalls: ToolCallInfo[]): ToolRenderItem[] {
  const items: ToolRenderItem[] = []
  let index = 0

  while (index < toolCalls.length) {
    const toolCall = toolCalls[index]
    const normalizedName = formatToolName(toolCall.name)
    if (normalizedName !== "Read") {
      items.push({ key: toolCall.id, kind: "single", toolCall })
      index += 1
      continue
    }

    const group = [toolCall]
    index += 1
    while (index < toolCalls.length && formatToolName(toolCalls[index].name) === "Read") {
      group.push(toolCalls[index])
      index += 1
    }

    items.push(
      group.length === 1
        ? { key: group[0].id, kind: "single", toolCall: group[0] }
        : {
            key: `read_group-${group.map((item) => item.id).join("-")}`,
            kind: "read_group",
            toolCalls: group,
          },
    )
  }

  return items
}


// 与 packages/agent-react 的同名同签名函数保持一致。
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

function ExecutionToolRow({ toolCall }: { toolCall: ToolCallInfo }) {
  const normalizedName = formatToolName(toolCall.name)
  const typeLabel = executionToolTypeLabel(toolCall)
  const intent = executionToolIntent(toolCall)
  const label = intent ? `${typeLabel}：${intent}` : typeLabel
  const failed = toolCall.status === "error" || toolCall.status === "cancelled"
  const iconClass = cn(
    "size-3.5 shrink-0",
    failed ? "text-[hsl(var(--destructive))]" : "text-[hsl(var(--muted-foreground))]",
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
              : normalizedName === "Read" || normalizedName === "ReadSkill"
                ? <BookOpen className={iconClass} aria-hidden="true" />
                : normalizedName === "Grep" || normalizedName === "Glob" || normalizedName === "search_skills"
                  ? <Search className={iconClass} aria-hidden="true" />
                  : normalizedName === "get_skill_content"
                    ? <BookOpen className={iconClass} aria-hidden="true" />
                    : normalizedName === "Agent"
                      ? <Bot className={iconClass} aria-hidden="true" />
                      : <Wrench className={iconClass} aria-hidden="true" />
  return (
    <details className="group border-b border-[hsl(var(--border)/0.35)] py-1.5 last:border-b-0">
      <summary className="flex cursor-pointer list-none items-center gap-1 text-xs leading-[22px] text-[hsl(var(--muted-foreground))] [&::-webkit-details-marker]:hidden">
        {icon}
        <span className="min-w-0 truncate">{label}</span>
      </summary>
      <div className="mt-1 pl-5 text-[11px] leading-5 text-[hsl(var(--muted-foreground))]">
        <div className="font-medium text-[hsl(var(--foreground))]">参数</div>
        <pre className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words font-mono">{formatArgs(toolCall.arguments)}</pre>
        {toolCall.result != null ? <>
          <div className="mt-2 font-medium text-[hsl(var(--foreground))]">结果</div>
          <pre className="mt-1 max-h-96 overflow-auto whitespace-pre-wrap break-words font-mono">{typeof toolCall.result === "string" ? toolCall.result : JSON.stringify(toolCall.result, null, 2)}</pre>
        </> : null}
      </div>
    </details>
  )
}
function formatArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

function AssistantTurnBlockBase({
  turnKey,
  sessionId,
  messages: rawMessages,
  isStreaming = false,
  askAnswers,
  onAnswer,
  sessionStatus,
  level = 1,
  forceExpanded = false,
  customization,
}: Props) {
  const isDeveloperMode = useRenderModeStore((state) => state.renderMode === "developer")
  const messages = Array.isArray(rawMessages) ? rawMessages : []
  const allToolCalls = useMemo(() => messages.flatMap((m) => m.tool_calls ?? []), [messages])
  const detailToolCalls = useMemo(
    () =>
      allToolCalls.filter(
        (toolCall) =>
          formatToolName(toolCall.name) !== "AskUserQuestion" &&
          !isPlanUpdateTool(toolCall) &&
          // 工作流运行由折叠区外的 WorkflowRunBlock 承载,折叠区内不再计入/展示
          !isWorkflowRunToolName(toolCall.name),
      ),
    [allToolCalls],
  )
  const workflowRunToolCallIds = useMemo(
    () =>
      allToolCalls.filter((toolCall) => isWorkflowRunToolName(toolCall.name)).map((tc) => tc.id),
    [allToolCalls],
  )
  // 工作流运行也要订阅子消息:步骤 fork 写的文件同样属于本回合的交付
  const hasAgentToolCall = useMemo(
    () =>
      allToolCalls.some((toolCall) => formatToolName(toolCall.name) === "Agent") ||
      workflowRunToolCallIds.length > 0,
    [allToolCalls, workflowRunToolCallIds],
  )
  const displayModeMemoryKey = `${sessionId}:${rawMessages[0]?.entry_id ?? turnKey}`
  const sessionMessages = useChatStore((state) =>
    hasAgentToolCall ? state.messages[sessionId] ?? EMPTY_MESSAGES : EMPTY_MESSAGES,
  )
  const agentLoops = useChatStore((state) =>
    hasAgentToolCall ? state.agentLoops[sessionId] ?? EMPTY_AGENT_LOOPS : EMPTY_AGENT_LOOPS,
  )
  const turnMessages = useMemo(
    () =>
      hasAgentToolCall
        ? collectTurnMessages({ rootMessages: messages, sessionMessages, agentLoops })
        : messages,
    [agentLoops, hasAgentToolCall, messages, sessionMessages],
  )
  const assistantTurnMessages = useMemo(
    () => turnMessages.filter((message) => message.role === "assistant"),
    [turnMessages],
  )
  const hasActionableToolCall = useMemo(
    () =>
      assistantTurnMessages.some(
        (message) =>
          message.status === "failed" ||
          message.status === "interrupted" ||
          (message.tool_calls ?? []).some(
            (toolCall) => toolCall.status === "error" || toolCall.status === "cancelled",
          ),
      ),
    [assistantTurnMessages],
  )
  const [displayMode, setDisplayMode] = useState<TurnDisplayMode>(
    () =>
      forceExpanded
        ? "detail"
        : turnDisplayModeMemory.get(displayModeMemoryKey) ??
          defaultTurnDisplayMode({ forceExpanded, hasActionableToolCall, isStreaming }),
  )
  const wasStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (
      wasStreamingRef.current &&
      !isStreaming &&
      !forceExpanded &&
      !turnDisplayModeMemory.has(displayModeMemoryKey)
    ) {
      setDisplayMode(
        defaultTurnDisplayMode({ forceExpanded, hasActionableToolCall, isStreaming }),
      )
    }
    wasStreamingRef.current = isStreaming
  }, [displayModeMemoryKey, forceExpanded, hasActionableToolCall, isStreaming])
  const persistentAskUserQuestions = useMemo(
    () => getPersistentAskUserQuestions(assistantTurnMessages),
    [assistantTurnMessages],
  )
  // 工作流步骤 fork 的工具调用:它们不经 collectTurnMessages(那条链只从 Agent
  // 调用生根),但步骤里写的文件同样是本回合交付。只并进工具调用集合,不并进
  // assistantTurnMessages——执行轨迹由 WorkflowRunBlock 承载,并进去会重复渲染。
  const workflowChildToolCalls = useMemo(() => {
    if (workflowRunToolCallIds.length === 0) return []
    const loopNames = new Set(
      Object.entries(agentLoops)
        .filter(
          ([, info]) => info.workflowRunId && workflowRunToolCallIds.includes(info.workflowRunId),
        )
        .map(([loopName]) => loopName),
    )
    if (loopNames.size === 0) return []
    return sessionMessages
      .filter((message) => message.loop_name && loopNames.has(message.loop_name))
      .flatMap((message) => message.tool_calls ?? [])
  }, [agentLoops, sessionMessages, workflowRunToolCallIds])
  // 含子智能体循环的全部工具调用（文件交付卡片需要看到 fork Agent 写入的文件）。
  const turnToolCalls = useMemo(
    () => [...assistantTurnMessages.flatMap((m) => m.tool_calls ?? []), ...workflowChildToolCalls],
    [assistantTurnMessages, workflowChildToolCalls],
  )
  const fileToolCalls = useMemo(
    () => getSuccessfulFileOutputToolCalls(turnToolCalls),
    [turnToolCalls],
  )
  const resourceBlocks = useMemo(
    () => getInlineResourceBlocks(assistantTurnMessages),
    [assistantTurnMessages],
  )
  const previewToolCalls = useMemo(
    () => getPreviewToolCalls(assistantTurnMessages),
    [assistantTurnMessages],
  )
  // 本轮触发的工作流运行:块渲染在执行过程折叠区之后、总结文本之前——
  // 「思考(折叠)→工作流卡→总结在卡下方」,且随回合持久。
  const workflowRunToolCalls = useMemo(
    () =>
      messages
        .filter((message) => message.role === "assistant")
        .flatMap((message) => message.tool_calls ?? [])
        .filter((turnToolCall) => isWorkflowRunToolName(turnToolCall.name)),
    [messages],
  )
  const finalMessage = useMemo(
    () => getLastContentMessage(messages),
    [messages],
  )
  const finalOrderedParts = useMemo(
    () => finalMessage
      ? getOrderedMessageParts(
          finalMessage,
          (finalMessage.tool_calls ?? []).filter(
            (toolCall) =>
              !isPlanUpdateTool(toolCall) &&
              formatToolName(toolCall.name) !== "AskUserQuestion" &&
              // 工作流运行由 WorkflowRunBlock 独占渲染,compact 内联再画一遍会重复
              !isWorkflowRunToolName(toolCall.name),
          ),
        )
      : [],
    [finalMessage],
  )
  const effectiveMode = resolveTurnDisplayMode({ isStreaming, displayMode })
  const compactOrderedToolIds = useMemo(
    () => new Set(
      effectiveMode === "compact" && finalOrderedParts.length > 0
        ? finalOrderedParts.flatMap((part) => part.type === "tools" ? part.toolCalls.map((tool) => tool.id) : [])
        : [],
    ),
    [effectiveMode, finalOrderedParts],
  )
  const finalMessageText = useMemo(
    () =>
      finalMessage ? getTextContent(normalizeMessageContent(finalMessage.content)).trim() : "",
    [finalMessage],
  )
  const hasInterruptedState = messages.some((message) => message.status === "interrupted")
  const hasFailedWithoutContent = messages.some(
    (message) => message.status === "failed" && !hasRenderableMessageContent(message),
  )
  const hasExecutionProcess =
    detailToolCalls.length > 0 ||
    persistentAskUserQuestions.length > 0 ||
    messages.some((message) => Boolean(message.reasoning)) ||
    resourceBlocks.length > 0
  const executionDurationMs = getExecutionDurationMs({
    // 根消息的 duration 已覆盖等待子智能体的墙钟时间，不能再累计 turnMessages
    // 里收集到的子循环，否则嵌套和并行 Agent 都会重复计时。
    messages,
    isStreaming,
  })
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    if (!isStreaming) return
    const timer = window.setInterval(() => setClock(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [isStreaming])
  const liveExecutionDurationMs = isStreaming
    ? getExecutionDurationMs({ messages, isStreaming, now: clock })
    : executionDurationMs

  const observedMemoryRefs = useMemo(() => collectMemoryRefs(messages), [messages])
  const [cachedMemoryRefs, setCachedMemoryRefs] = useState<MemoryRefInfo[]>([])
  useEffect(() => {
    if (observedMemoryRefs.length > 0) setCachedMemoryRefs(observedMemoryRefs)
  }, [observedMemoryRefs])
  const memoryRefs =
    observedMemoryRefs.length > 0 ? observedMemoryRefs : cachedMemoryRefs

  return (
    <div
      aria-busy={isStreaming || undefined}
      className={cn(
        "flex flex-col gap-3",
        level === 2 && "gap-2.5",
        customization?.classNames?.assistantTurn,
      )}
    >
      {memoryRefs.length > 0 && (
        <MemoryRefsHint refs={memoryRefs} />
      )}
      {hasInterruptedState && (
        <div className="ml-4 w-fit rounded-full border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-2.5 py-1 text-[10px] font-medium text-[hsl(var(--swf-warning))]">
          已中断
        </div>
      )}
      {hasFailedWithoutContent && (
        <div className="ml-4 w-fit rounded-full border border-[hsl(var(--destructive)/0.3)] bg-[hsl(var(--destructive)/0.1)] px-2.5 py-1 text-[10px] font-medium text-[hsl(var(--destructive))]">
          生成失败
        </div>
      )}
      {hasExecutionProcess && (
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
                const nextMode = displayMode === "detail" ? "compact" : "detail"
                setDisplayMode(nextMode)
                turnDisplayModeMemory.set(displayModeMemoryKey, nextMode)
              }}
              aria-expanded={effectiveMode === "detail"}
              aria-label={effectiveMode === "detail" ? "收起执行过程" : "展开执行过程"}
              data-testid="assistant-execution-summary"
              className="inline-flex min-w-0 max-w-full select-none items-center gap-1 bg-transparent p-0 text-left text-xs leading-[22px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
            >
              <span className="min-w-0 truncate">
                {executionSummaryLabel({
                  messages: assistantTurnMessages,
                  isStreaming,
                  durationMs: liveExecutionDurationMs,
                  sessionStatus,
                  askAnswers,
                })}
              </span>
              <ChevronRight
                size={14}
                style={{
                  transitionDuration: "var(--motion-duration-base)",
                  transitionTimingFunction: "var(--motion-ease-enter)",
                }}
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
      )}
      {hasExecutionProcess && effectiveMode === "detail" ? (
        <div className="ml-10 flex flex-col gap-3 pt-1">
          <AssistantMessages
            messages={assistantTurnMessages}
            isStreaming={isStreaming}
            sessionId={sessionId}
            askAnswers={askAnswers}
            onAnswer={onAnswer}
            sessionStatus={sessionStatus}
            level={level}
            turnToolCalls={turnToolCalls}
            showToolDetails
            hideAskUserQuestions
            hideMessageContentFor={finalMessage}
            customization={customization}
          />
        </div>
      ) : null}
      {workflowRunToolCalls.length > 0 ? (
        <div className="ml-10 flex flex-col gap-3">
          {workflowRunToolCalls.map((workflowToolCall) => (
            <WorkflowRunBlock
              key={workflowToolCall.id}
              toolCall={workflowToolCall}
              sessionId={sessionId}
            />
          ))}
        </div>
      ) : null}
      {resourceBlocks.some((block) => !compactOrderedToolIds.has(block.toolCallId)) ? (
        <div className="ml-10 flex flex-col gap-3">
          {resourceBlocks.filter((block) => !compactOrderedToolIds.has(block.toolCallId)).map((block) => (
            <ResourceIframe key={block.key} ui={block.ui} sessionId={sessionId} />
          ))}
        </div>
      ) : null}
      {previewToolCalls.some(({ toolCall }) => !compactOrderedToolIds.has(toolCall.id)) ? (
        <div className="ml-10 flex flex-wrap gap-x-3 gap-y-1">
          {previewToolCalls.filter(({ toolCall }) => !compactOrderedToolIds.has(toolCall.id)).map(({ key, toolCall, turnBlocks }) => (
            <ToolPreviewAction
              key={key}
              toolCall={toolCall}
              sessionId={sessionId}
              turnBlocks={turnBlocks}
              className="text-xs leading-[22px]"
            />
          ))}
        </div>
      ) : null}
      {isDeveloperMode && fileToolCalls.some((toolCall) => !compactOrderedToolIds.has(toolCall.id)) ? (
        <div className="ml-10 flex flex-wrap gap-x-3 gap-y-1">
          {fileToolCalls.filter((toolCall) => !compactOrderedToolIds.has(toolCall.id)).map((toolCall) => (
            <ToolFilePreviewAction
              key={toolCall.id}
              toolCall={toolCall}
              sessionId={sessionId}
              className="max-w-full text-xs leading-[22px] text-[hsl(var(--swf-link-text))]"
            />
          ))}
        </div>
      ) : null}
      {effectiveMode === "compact" && finalMessage && finalOrderedParts.length > 0 ? (
        <div className="ml-10 flex flex-col gap-3">
          {finalOrderedParts.map((part) => part.type === "text" ? (
              <AssistantMessageContent
                key={part.key}
                message={{ ...finalMessage, content: part.content }}
                isStreaming={isStreaming && finalMessage === messages[messages.length - 1]}
                sessionId={sessionId}
                reasoning={undefined}
                className={customization?.classNames?.assistantText}
                toolCalls={turnToolCalls}
            />
          ) : (
            <div key={part.key} className="flex flex-col gap-3">
              {part.toolCalls.flatMap((toolCall) => [
                ...resourceBlocks.filter((block) => block.toolCallId === toolCall.id).map((block) => (
                  <ResourceIframe key={block.key} ui={block.ui} sessionId={sessionId} />
                )),
                ...previewToolCalls.filter((item) => item.toolCall.id === toolCall.id).map(({ key, toolCall: previewToolCall, turnBlocks }) => (
                  <ToolPreviewAction key={key} toolCall={previewToolCall} sessionId={sessionId} turnBlocks={turnBlocks} className="text-xs leading-[22px]" />
                )),
                ...fileToolCalls.filter((fileToolCall) => fileToolCall.id === toolCall.id).map((fileToolCall) => (
                  <ToolFilePreviewAction key={fileToolCall.id} toolCall={fileToolCall} sessionId={sessionId} className="max-w-full text-xs leading-[22px] text-[hsl(var(--swf-link-text))]" />
                )),
              ])}
            </div>
          ))}
        </div>
      ) : null}
      {finalMessage && finalOrderedParts.length === 0 ? (
        <div className="ml-10">
          <AssistantMessageContent
            message={finalMessage}
            isStreaming={isStreaming && finalMessage === messages[messages.length - 1]}
            sessionId={sessionId}
            reasoning={undefined}
            className={customization?.classNames?.assistantText}
            toolCalls={turnToolCalls}
          />
        </div>
      ) : null}
      <PersistentAskUserQuestions
        questions={persistentAskUserQuestions}
        sessionId={sessionId}
        askAnswers={askAnswers}
        onAnswer={onAnswer}
        sessionStatus={sessionStatus}
        level={level}
        customization={customization}
      />
      {SHOW_FILE_DELIVERY_CARDS && level === 1 && (
        // 用合并后的轮次消息：子智能体（fork Agent）写入的文件也要出交付卡片。
        <FileDeliveryCards toolCalls={turnToolCalls} sessionId={sessionId} />
      )}
      {level === 1 && !isStreaming && finalMessageText ? (
        // 反馈行（原型）：轮次底部的复制入口。
        <MessageActions content={finalMessageText} className="-mt-1.5" />
      ) : null}
    </div>
  )
}

function areAssistantTurnBlockPropsEqual(prev: Props, next: Props) {
  return (
    prev.turnKey === next.turnKey &&
    prev.sessionId === next.sessionId &&
    prev.messages === next.messages &&
    prev.isStreaming === next.isStreaming &&
    prev.isLastTurn === next.isLastTurn &&
    prev.askAnswers === next.askAnswers &&
    prev.onAnswer === next.onAnswer &&
    prev.sessionStatus === next.sessionStatus &&
    prev.level === next.level &&
    prev.forceExpanded === next.forceExpanded &&
    prev.customization === next.customization
  )
}

export const AssistantTurnBlock = memo(AssistantTurnBlockBase, areAssistantTurnBlockPropsEqual)

function PersistentAskUserQuestions({
  questions,
  sessionId,
  askAnswers,
  onAnswer,
  sessionStatus,
  level,
  customization,
}: {
  questions: ReturnType<typeof getPersistentAskUserQuestions>
  sessionId: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  level: 1 | 2
  customization?: ChatViewCustomization
}) {
  const activeQuestionId = questions
    .filter(({ toolCall }) => toolCall.status === "pending")
    .at(-1)?.toolCall.id
  return questions.map(({ toolCall, turnBlocks }) =>
    customization?.components?.ToolCall ? (
      <customization.components.ToolCall
        key={toolCall.id}
        toolCall={toolCall}
        answerData={askAnswers?.[toolCall.id]}
        onAnswer={onAnswer}
        answered={toolCallAnswered(toolCall, sessionStatus, askAnswers?.[toolCall.id])}
        sessionId={sessionId}
        sessionStatus={sessionStatus}
        level={level}
        turnBlocks={turnBlocks}
        customization={customization}
      />
    ) : (
      <ToolCallBlock
        key={toolCall.id}
        toolCall={toolCall}
        answerData={askAnswers?.[toolCall.id]}
        onAnswer={onAnswer}
        answered={toolCallAnswered(toolCall, sessionStatus, askAnswers?.[toolCall.id])}
        sessionId={sessionId}
        sessionStatus={sessionStatus}
        isActiveQuestion={toolCall.id === activeQuestionId}
        level={level}
        turnBlocks={turnBlocks}
        customization={customization}
      />
    ),
  )
}

function DetailedToolCallList({
  toolCalls,
  message,
  sessionId,
  sessionStatus,
  askAnswers,
  onAnswer,
  level,
  customization,
}: {
  toolCalls: ToolCallInfo[]
  message: ChatMessage
  sessionId: string
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  level: 1 | 2
  customization?: ChatViewCustomization
}) {
  return (
    <div className="flex flex-col gap-2">
      {groupDetailedToolCalls(toolCalls).map((item) => {
        if (item.kind === "read_group") {
          return (
            <CompactToolGroupBlock
              key={item.key}
              toolCalls={item.toolCalls}
              reasoning={undefined}
              sessionId={sessionId}
              sessionStatus={sessionStatus}
              askAnswers={askAnswers}
              onAnswer={onAnswer}
              turnBlocks={message.blocks}
              level={level}
              customization={customization}
            />
          )
        }
        const { toolCall } = item
        return customization?.components?.ToolCall ? (
          <customization.components.ToolCall
            key={toolCall.id}
            toolCall={toolCall}
            answerData={askAnswers?.[toolCall.id]}
            onAnswer={onAnswer}
            answered={toolCallAnswered(toolCall, sessionStatus, askAnswers?.[toolCall.id])}
            sessionId={sessionId}
            sessionStatus={sessionStatus}
            level={level}
            turnBlocks={message.blocks}
            reasoning={undefined}
            customization={customization}
          />
        ) : (
          <ToolCallBlock
            key={toolCall.id}
            toolCall={toolCall}
            answerData={askAnswers?.[toolCall.id]}
            onAnswer={onAnswer}
            answered={toolCallAnswered(toolCall, sessionStatus, askAnswers?.[toolCall.id])}
            sessionId={sessionId}
            sessionStatus={sessionStatus}
            level={level}
            turnBlocks={message.blocks}
            customization={customization}
          />
        )
      })}
    </div>
  )
}

function AssistantMessages({
  messages,
  isStreaming,
  sessionId,
  askAnswers,
  onAnswer,
  sessionStatus,
  level,
  showToolDetails,
  hideAskUserQuestions,
  hideMessageContentFor,
  customization,
  turnToolCalls,
}: {
  messages: ChatMessage[]
  isStreaming: boolean
  sessionId: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  level: 1 | 2
  showToolDetails: boolean
  hideAskUserQuestions?: boolean
  hideMessageContentFor?: ChatMessage | null
  customization?: ChatViewCustomization
  /** 整轮（含子 Agent 循环）工具调用，透传给每一步的 AssistantMessageContent 接引用角标。 */
  turnToolCalls?: ToolCallInfo[]
}) {
  const isDeveloperMode = useRenderModeStore((state) => state.renderMode === "developer")
  const latestReasoningIndex = isStreaming
    ? findLatestReasoningMessageIndex(messages)
    : -1

  return messages.map((message, index) =>
    isRenderableAssistantMessage(message, isStreaming && index === messages.length - 1)
      ? (() => {
          const isStreamingLastMessage = isStreaming && index === messages.length - 1
          const reasoning = message.reasoning
          const showReasoning =
            !!reasoning && (isDeveloperMode || (isStreaming && index === latestReasoningIndex))
          const toolCalls = (message.tool_calls ?? []).filter(
            (toolCall) =>
              !isPlanUpdateTool(toolCall) &&
              (!hideAskUserQuestions || formatToolName(toolCall.name) !== "AskUserQuestion"),
          )
          const hasToolCalls = toolCalls.length > 0
          const orderedParts = getOrderedMessageParts(message, toolCalls)

          return (
            <div
              key={message.entry_id ?? `${message.timestamp ?? "assistant"}-${index}`}
              className="flex flex-col gap-3"
            >
              {showReasoning && (
                <Reasoning isStreaming={isStreamingLastMessage}>
                  <ReasoningTrigger
                    wordCount={reasoning.length}
                    className="gap-1 rounded-none p-0 text-xs leading-[22px]"
                  >
                    <span>{isStreamingLastMessage ? "正在思考" : "已思考"}</span>
                  </ReasoningTrigger>
                  <ReasoningContent className="mt-1.5 rounded-none border-0 bg-transparent px-0 py-0 text-xs leading-[22px]">
                    {reasoning}
                  </ReasoningContent>
                </Reasoning>
              )}
              {orderedParts.length > 0 ? orderedParts.map((part) =>
                part.type === "text" ? (
                  <AssistantMessageContent
                    key={part.key}
                    message={{ ...message, content: part.content }}
                    isStreaming={isStreamingLastMessage}
                    sessionId={sessionId}
                    reasoning={undefined}
                    toolCalls={turnToolCalls}
                    className={cn(
                      "text-xs leading-[22px]",
                      customization?.classNames?.assistantText,
                    )}
                  />
                ) : showToolDetails ? (
                  <DetailedToolCallList
                    key={part.key}
                    toolCalls={part.toolCalls}
                    message={message}
                    sessionId={sessionId}
                    sessionStatus={sessionStatus}
                    askAnswers={askAnswers}
                    onAnswer={onAnswer}
                    level={level}
                    customization={customization}
                  />
                ) : null,
              ) : message !== hideMessageContentFor ? (
                <AssistantMessageContent
                  message={message}
                  isStreaming={isStreamingLastMessage}
                  sessionId={sessionId}
                  reasoning={undefined}
                  className={cn(
                    "text-xs leading-[22px]",
                    customization?.classNames?.assistantText,
                  )}
                  toolCalls={turnToolCalls}
                />
              ) : null}

              {orderedParts.length === 0 && hasToolCalls && showToolDetails ? (
                <DetailedToolCallList
                  toolCalls={toolCalls}
                  message={message}
                  sessionId={sessionId}
                  sessionStatus={sessionStatus}
                  askAnswers={askAnswers}
                  onAnswer={onAnswer}
                  level={level}
                  customization={customization}
                />
              ) : null}
            </div>
          )
        })()
      : null,
  )
}

function isRenderableAssistantMessage(message: ChatMessage, isStreaming: boolean) {
  if (message.reasoning || (message.tool_calls?.length ?? 0) > 0) {
    return true
  }

  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const text = getMessageText(message)

  if (text || imageParts.length > 0 || fileParts.length > 0 || isStreaming) {
    return true
  }

  return (
    message.blocks?.some(
      (block) =>
        block.type === "tool_ui" &&
        block.tool_call_id &&
        isUiMeta(block.content) &&
        block.content.target === "inline",
    ) ?? false
  )
}

function CompactToolGroupBlock({
  toolCalls,
  reasoning,
  sessionId,
  sessionStatus,
  askAnswers,
  onAnswer,
  turnBlocks,
  level,
  customization,
}: {
  toolCalls: ToolCallInfo[]
  reasoning?: string
  sessionId: string
  sessionStatus?: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  turnBlocks?: NonNullable<ChatMessage["blocks"]>
  level: 1 | 2
  customization?: ChatViewCustomization
}) {
  return (
    <div className="flex flex-col gap-0.5">
      {toolCalls.map((toolCall) => {
        const CustomToolCall = customization?.components?.ToolCall
        return CustomToolCall ? (
          <CustomToolCall
            key={toolCall.id}
            toolCall={toolCall}
            answerData={askAnswers?.[toolCall.id]}
            onAnswer={onAnswer}
            answered={toolCallAnswered(toolCall, sessionStatus, askAnswers?.[toolCall.id])}
            sessionId={sessionId}
            sessionStatus={sessionStatus}
            level={level}
            turnBlocks={turnBlocks}
            customization={customization}
          />
        ) : (
          <ToolCallBlock
            key={toolCall.id}
            toolCall={toolCall}
            answerData={askAnswers?.[toolCall.id]}
            onAnswer={onAnswer}
            answered={toolCallAnswered(toolCall, sessionStatus, askAnswers?.[toolCall.id])}
            sessionId={sessionId}
            sessionStatus={sessionStatus}
            level={level}
            turnBlocks={turnBlocks}
            reasoning={undefined}
            customization={customization}
          />
        )
      })}
      {reasoning ? <ThinkingBadge reasoning={reasoning} variant="block" /> : null}
    </div>
  )
}

function AssistantMessageContent({
  message,
  isStreaming,
  sessionId,
  reasoning,
  className,
  toolCalls,
}: {
  message: ChatMessage
  isStreaming: boolean
  sessionId: string
  reasoning?: string
  className?: string
  /** 本轮（含子 Agent 循环）全部工具调用，用于把 kb_search 命中接到答案里的 [n] 角标上。
   * 不传则退化成只用这条消息自己的 tool_calls（第二处调用点：折叠详情逐步展示，
   * 那里天然就是"当前消息自己的调用"）。*/
  toolCalls?: ToolCallInfo[]
}) {
  const effectiveToolCalls = toolCalls ?? message.tool_calls
  // useMemo 而非每次渲染直接算：MarkdownContent 的 resolvedChildren/resolvedComponents
  // 依赖 citations 的引用相等来跳过重算，流式渲染期间每帧算一个新对象会让那层
  // memoization 形同虚设。
  const citations = useMemo(
    () => buildCitationsFromToolCalls(effectiveToolCalls),
    [effectiveToolCalls],
  )
  const fileParts = getFileParts(message.content)
  const imageParts = getImageParts(message.content)
  const text =
    typeof message.content === "string"
      ? message.content.trim()
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
          .trim()

  const failed = message.status === "failed"
  if (
    !text &&
    imageParts.length === 0 &&
    fileParts.length === 0 &&
    !isStreaming &&
    !reasoning &&
    !failed
  ) {
    return null
  }

  return (
    <div className="flex flex-col gap-3">
      {failed ? (
        <div className="w-fit rounded-full border border-[hsl(var(--destructive)/0.3)] bg-[hsl(var(--destructive)/0.1)] px-2.5 py-1 text-[10px] font-medium text-[hsl(var(--destructive))]">
          生成失败
        </div>
      ) : null}
      {imageParts.length > 0 && (
        <div className="grid gap-2">
          {imageParts.map((part) => (
            <img
              key={part.image_url.url}
              src={part.image_url.url}
              alt="消息附件"
              className="max-h-72 rounded-xl border border-[hsl(var(--border))] object-cover"
            />
          ))}
        </div>
      )}
      <MessageFileAttachmentList files={fileParts} />
      {text ? (
        <AssistantText
          text={text}
          sessionId={sessionId}
          messageId={message.entry_id}
          reasoning={reasoning}
          className={className}
          citations={citations}
        />
      ) : null}
      {!text && reasoning ? <ThinkingBadge reasoning={reasoning} variant="block" /> : null}
    </div>
  )
}

function AssistantText({
  text,
  sessionId,
  messageId,
  reasoning,
  className,
  citations,
}: {
  text: string
  sessionId: string
  messageId?: string
  reasoning?: string
  className?: string
  citations?: ReturnType<typeof buildCitationsFromToolCalls>
}) {
  const sendMessage = useCallback(
    async (content: string) => {
      getSocket().send(sessionId, content)
    },
    [sessionId],
  )

  const cardCtx = useMemo<CardContextValue>(
    () => ({ sessionId, messageId, sendMessage }),
    [sessionId, messageId, sendMessage],
  )

  return (
    <div className={cn("text-[15px] leading-8 text-[hsl(var(--foreground))]", className)}>
      <CardContext.Provider value={cardCtx}>
        <MarkdownContent
          mode="streaming"
          sessionId={sessionId}
          className="prose prose-invert chat-prose inline max-w-none [&_li>p]:inline [&_p:last-child]:inline"
          controls={{ code: true }}
          citations={citations}
        >
          {text}
        </MarkdownContent>
      </CardContext.Provider>
      {reasoning ? <ThinkingBadge reasoning={reasoning} /> : null}
    </div>
  )
}

function MemoryRefsHint({ refs: rawRefs }: { refs: MemoryRefInfo[] }) {
  const refs = Array.isArray(rawRefs) ? rawRefs : []
  const [expanded, setExpanded] = useState(false)
  const hasSkill = refs.some((r) => r.skill_name)
  const label = hasSkill ? "参考了该技能的历史经验" : "参考了历史经验"

  return (
    <div className="relative z-[1] ml-1 w-[calc(100%-0.25rem)] max-w-[680px] self-start">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[hsl(var(--primary)/0.22)] bg-[hsl(var(--primary)/0.07)] px-3 text-xs font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary)/0.12)]"
      >
        <BookOpen size={12} />
        <span>{label}（{refs.length}）</span>
        <ChevronRight
          size={10}
          className={cn("transition-transform", expanded && "rotate-90")}
        />
      </button>
      {expanded && (
        <div className="mt-2 flex flex-col gap-2 rounded-xl border border-[hsl(var(--border)/0.8)] bg-[hsl(var(--muted)/0.28)] p-2.5">
          {refs.map((ref) => (
            <div
              key={ref.id}
              className="rounded-lg border border-[hsl(var(--border)/0.55)] bg-[hsl(var(--background)/0.72)] px-3 py-2.5"
            >
              <p className="line-clamp-2 break-words text-xs leading-5 text-[hsl(var(--foreground)/0.86)]">
                {ref.content_preview}
              </p>
              {ref.skill_name && (
                <span className="mt-1.5 inline-flex rounded-md bg-[hsl(var(--primary)/0.09)] px-2 py-0.5 text-[10px] font-medium text-[hsl(var(--primary))]">
                  {ref.skill_name}
                </span>
              )}
            </div>
          ))}
          <a
            href={MEMORIES_ROUTE}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-7 self-start items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary)/0.08)]"
          >
            查看全部经验
            <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        </div>
      )}
    </div>
  )
}
