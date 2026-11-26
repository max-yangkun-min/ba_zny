import { lastChatRun, terminalChatLabel, formatExecutionDuration } from "./chat-run"
import { KeepToolStepsOpenContext } from "../components/ExecutionProcessContext"
import { useOptionalBladeClient } from "../context"
import { getServerTime } from "@blade-hq/agent-client/internal"
import { MessageImage } from "../components/MessageImage"
import {
  ArrowUpRight,
  BookOpen,
  Bot,
  ChevronRight,
} from "lucide-react"
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { buildCitationsFromToolCalls } from "./lib/citations"
import { getFileParts, getImageParts, getTextContent, normalizeMessageContent } from "@blade-hq/agent-client/internal"
import { isUiMeta } from "./lib/ui-meta"
import {
  collectInlineToolUiCards,
  collectPreviewToolUiCards,
  isWorkflowRunToolName,
  namedSubagent,
} from "@blade-hq/agent-client/internal"
import { cn } from "../lib/utils"
import type { ChatMessage, MemoryRefInfo, ToolCallInfo } from "@blade-hq/agent-client/internal"
import { sendToSession } from "./runtime/actions"
import { useSessionHandle, useSessionState } from "./runtime/session-source"
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
  ThinkingBadge,
} from "./ai-elements/reasoning"
import { Shimmer } from "./ai-elements/shimmer"
import { CardContext, type CardContextValue } from "./card/CardContext"
import { MarkdownContent } from "./markdown/MarkdownContent"
import type { AskUserAnswerData } from "./AskUserQuestionBlock"
import { FileDeliveryCards } from "./FileDeliveryCards"
import { MessageActions } from "./MessageActions"
import { MessageFileAttachmentList } from "./MessageFileAttachmentList"
import { isPlanUpdateTool } from "../components/PlanUpdateBlock"
import { ToolUiCard } from "./ToolUiCard"
import { ToolCallBlock, ToolFilePreviewAction, ToolPreviewAction } from "./ToolCallBlock"
import { WorkflowRunBlock } from "./WorkflowRunBlock"
import { NamedSubagentCard } from "./RelatedWork"
import { type ChatViewCustomization, useChatCustomization } from "./customization"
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
import { useChatEnvironment, useChatRenderMode } from "./runtime/environment"

export { collectTurnMessages, getPersistentAskUserQuestions } from "./assistant-turn-questions"

interface Props {
  turnKey: string
  sessionId: string
  messages: ChatMessage[]
  isStreaming?: boolean
  isReasoningRevealing?: boolean
  isLastTurn?: boolean
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  level?: 1 | 2
  forceExpanded?: boolean
  excludeDeliveredPaths?: ReadonlySet<string>
  customization?: ChatViewCustomization
}

export type TurnDisplayMode = "compact" | "detail"

const EMPTY_MESSAGES: ChatMessage[] = []

const EMPTY_AGENT_LOOPS: Record<string, { toolCallId: string; workflowRunId?: string }> = {}

// The message list virtualizer may unmount old turns. Keep the user's choice
// for the lifetime of this page without making it a global preference.
const turnDisplayModeMemory = new Map<string, TurnDisplayMode>()

const SHOW_FILE_DELIVERY_CARDS = true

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

export function resolveTurnDisplayMode({
  isStreaming: _isStreaming,
  displayMode,
}: {
  isStreaming: boolean
  displayMode: TurnDisplayMode
}): TurnDisplayMode {
  return displayMode
}

export { formatExecutionDuration } from "./chat-run"

export function getExecutionDurationMs({
  messages,
  isStreaming,
  now = null,
}: {
  messages: ChatMessage[]
  isStreaming: boolean
  now?: number | null
}) {
  const run = lastChatRun(messages)
  if (run?.duration_ms != null) return run.duration_ms
  if (run?.started_at && isStreaming && now !== null) {
    const start = Date.parse(run.started_at)
    if (Number.isFinite(start)) return Math.max(0, now - start)
  }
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
  if (!isStreaming || now === null) return knownDuration

  const startedAt = messages
    .map((message) => (message.timestamp ? Date.parse(message.timestamp) : Number.NaN))
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b)[0]
  if (startedAt === undefined) return knownDuration
  return Math.max(knownDuration, now - startedAt)
}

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
  const run = lastChatRun(messages)
  const runStatus = run?.status
  if (runStatus === "incomplete" && !isStreaming) return "本轮仍在执行"
  const terminal = terminalChatLabel(run)
  if (terminal) return terminal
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
  if (lastExceptionalEvent?.status === "cancelled") {
    const recovered = messages
      .slice(lastExceptionalEvent.messageIndex + 1)
      .some(hasRenderableMessageContent)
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

function AssistantTurnBlockBase({
  sessionId,
  messages: rawMessages,
  isStreaming = false,
  isReasoningRevealing = true,
  askAnswers,
  onAnswer,
  sessionStatus,
  level = 1,
  forceExpanded = false,
  excludeDeliveredPaths,
  customization,
}: Props) {
  const isDeveloperMode = useChatRenderMode() === "developer"
  const messages = Array.isArray(rawMessages) ? rawMessages : []
  const allToolCalls = useMemo(() => messages.flatMap((m) => m.tool_calls ?? []), [messages])
  const detailToolCalls = useMemo(
    () =>
      allToolCalls.filter(
        (toolCall) =>
          formatToolName(toolCall.name) !== "AskUserQuestion" &&
          !isPlanUpdateTool(toolCall) &&
          !isWorkflowRunToolName(toolCall.name),
      ),
    [allToolCalls],
  )
  const workflowRunToolCallIds = useMemo(
    () =>
      allToolCalls.filter((toolCall) => isWorkflowRunToolName(toolCall.name)).map((tc) => tc.id),
    [allToolCalls],
  )
  const hasAgentToolCall = useMemo(
    () =>
      allToolCalls.some((toolCall) => formatToolName(toolCall.name) === "Agent") ||
      workflowRunToolCallIds.length > 0,
    [allToolCalls, workflowRunToolCallIds],
  )
  const firstEntryId = rawMessages[0]?.entry_id
  const displayModeMemoryKey = sessionId && firstEntryId ? `${sessionId}:${firstEntryId}` : null
  const sessionMessages = useSessionState(sessionId, (state) =>
    hasAgentToolCall ? state.messages : EMPTY_MESSAGES,
  )
  const agentLoops = useSessionState(sessionId, (state) =>
    hasAgentToolCall ? state.agentLoops : EMPTY_AGENT_LOOPS,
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
        : (displayModeMemoryKey ? turnDisplayModeMemory.get(displayModeMemoryKey) : undefined) ??
          defaultTurnDisplayMode({ forceExpanded, hasActionableToolCall, isStreaming }),
  )
  const [userSelectedMode, setUserSelectedMode] = useState(false)
  const keepToolStepsOpen = useContext(KeepToolStepsOpenContext)
  const wasStreamingRef = useRef(isStreaming)
  useEffect(() => {
    if (
      wasStreamingRef.current &&
      !isStreaming &&
      !forceExpanded &&
      !userSelectedMode &&
      !(displayModeMemoryKey && turnDisplayModeMemory.has(displayModeMemoryKey))
    ) {
      setDisplayMode(
        defaultTurnDisplayMode({ forceExpanded, hasActionableToolCall, isStreaming }),
      )
    }
    wasStreamingRef.current = isStreaming
  }, [displayModeMemoryKey, forceExpanded, hasActionableToolCall, isStreaming, userSelectedMode])
  const persistentAskUserQuestions = useMemo(
    () => getPersistentAskUserQuestions(assistantTurnMessages),
    [assistantTurnMessages],
  )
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
  const turnToolCalls = useMemo(
    () => [...assistantTurnMessages.flatMap((m) => m.tool_calls ?? []), ...workflowChildToolCalls],
    [assistantTurnMessages, workflowChildToolCalls],
  )
  const fileToolCalls = useMemo(
    () => getSuccessfulFileOutputToolCalls(turnToolCalls),
    [turnToolCalls],
  )
  const resourceBlocks = useMemo(
    () => collectInlineToolUiCards(assistantTurnMessages),
    [assistantTurnMessages],
  )
  const previewToolCalls = useMemo(
    () => collectPreviewToolUiCards(assistantTurnMessages),
    [assistantTurnMessages],
  )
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
              !isWorkflowRunToolName(toolCall.name),
          ),
        )
      : [],
    [finalMessage],
  )
  const useExpandedToolDefault =
    keepToolStepsOpen &&
    !userSelectedMode &&
    !(displayModeMemoryKey && turnDisplayModeMemory.has(displayModeMemoryKey)) &&
    (detailToolCalls.length > 0 || workflowRunToolCalls.length > 0)
  const effectiveMode = resolveTurnDisplayMode({
    isStreaming,
    displayMode: useExpandedToolDefault ? "detail" : displayMode,
  })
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
  const terminalLabel = terminalChatLabel(lastChatRun(messages))
  const hasInterruptedState = messages.some((message) => message.status === "interrupted")
  const hasFailedWithoutContent = messages.some(
    (message) => message.status === "failed" && !hasRenderableMessageContent(message),
  )
  const hasExecutionProcess =
    detailToolCalls.length > 0 ||
    workflowRunToolCalls.length > 0 ||
    persistentAskUserQuestions.length > 0 ||
    messages.some((message) => Boolean(message.reasoning)) ||
    resourceBlocks.length > 0
  const client = useOptionalBladeClient()
  const executionDurationMs = getExecutionDurationMs({
    messages,
    isStreaming,
  })
  const [clock, setClock] = useState(() => performance.now())
  useEffect(() => {
    if (!isStreaming) return
    const timer = window.setInterval(() => setClock(performance.now()), 1000)
    return () => window.clearInterval(timer)
  }, [isStreaming])
  const liveExecutionDurationMs = isStreaming
    ? getExecutionDurationMs({
        messages, isStreaming,
        now: sessionId ? getServerTime(client, clock) : Date.now(),
      })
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
      part="assistant-turn"
      className={cn(
        "blade-chat-assistant-turn flex flex-col gap-3",
        level === 2 && "gap-2.5",
        customization?.classNames?.assistantTurn,
      )}
    >
      {memoryRefs.length > 0 && (
        <MemoryRefsHint refs={memoryRefs} />
      )}
      {!hasExecutionProcess && terminalLabel && <div className="text-xs text-muted-foreground">{terminalLabel}</div>}
      {hasInterruptedState && !terminalLabel && (
        <div className="w-fit rounded-full border border-[hsl(var(--swf-warning)/0.3)] bg-[hsl(var(--swf-warning-soft))] px-2.5 py-1 text-[10px] font-medium text-[hsl(var(--swf-warning))]">
          已中断
        </div>
      )}
      {hasFailedWithoutContent && !terminalLabel && (
        <div className="w-fit rounded-full border border-[hsl(var(--destructive)/0.3)] bg-[hsl(var(--destructive)/0.1)] px-2.5 py-1 text-[10px] font-medium text-[hsl(var(--destructive))]">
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
                setUserSelectedMode(true)
                const nextMode = effectiveMode === "detail" ? "compact" : "detail"
                setDisplayMode(nextMode)
                if (displayModeMemoryKey) turnDisplayModeMemory.set(displayModeMemoryKey, nextMode)
              }}
              aria-expanded={effectiveMode === "detail"}
              aria-label={effectiveMode === "detail" ? "收起执行过程" : "展开执行过程"}
              data-testid="assistant-execution-summary"
              className="-ml-2 inline-flex min-w-0 max-w-full select-none items-center gap-1 rounded-lg bg-transparent px-2 py-0.5 text-left text-xs leading-[22px] text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.5)] hover:text-[hsl(var(--foreground))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
            >
              {isStreaming ? (
                <Shimmer as="span" className="min-w-0 truncate font-medium">
                  {executionSummaryLabel({
                    messages: assistantTurnMessages,
                    isStreaming,
                    durationMs: liveExecutionDurationMs,
                    sessionStatus,
                    askAnswers,
                  })}
                </Shimmer>
              ) : (
                <span className="min-w-0 truncate">
                  {executionSummaryLabel({
                    messages: assistantTurnMessages,
                    isStreaming,
                    durationMs: liveExecutionDurationMs,
                    sessionStatus,
                    askAnswers,
                  })}
                </span>
              )}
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
        <div className="ml-10 flex flex-col gap-1">
          <AssistantMessages
            messages={assistantTurnMessages}
            isStreaming={isStreaming}
            isReasoningRevealing={isReasoningRevealing}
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
          {workflowRunToolCalls.map((workflowToolCall) => (
            <WorkflowRunBlock
              key={workflowToolCall.id}
              toolCall={workflowToolCall}
              sessionId={sessionId}
            />
          ))}
        </div>
      ) : null}
      {effectiveMode === "compact" && allToolCalls.filter(namedSubagent).map((tool) => (
        <NamedSubagentCard key={tool.id} tool={tool} sessionId={sessionId} />
      ))}
      {resourceBlocks.some((block) => !compactOrderedToolIds.has(block.toolCallId)) ? (
        <div className="flex flex-col gap-3">
          {resourceBlocks.filter((block) => !compactOrderedToolIds.has(block.toolCallId)).map((block) => (
            <ToolUiCard key={block.key} card={block.card} sessionId={sessionId} />
          ))}
        </div>
      ) : null}
      {previewToolCalls.some(({ toolCall }) => !compactOrderedToolIds.has(toolCall.id)) ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {previewToolCalls.filter(({ toolCall }) => !compactOrderedToolIds.has(toolCall.id)).map(({ key, toolCall, blocks }) => (
            <ToolPreviewAction
              key={key}
              toolCall={toolCall}
              sessionId={sessionId}
              turnBlocks={blocks}
              className="text-xs leading-[22px]"
            />
          ))}
        </div>
      ) : null}
      {isDeveloperMode && fileToolCalls.some((toolCall) => !compactOrderedToolIds.has(toolCall.id)) ? (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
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
        <div className="flex flex-col gap-3">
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
                  <ToolUiCard key={block.key} card={block.card} sessionId={sessionId} />
                )),
                ...previewToolCalls.filter((item) => item.toolCall.id === toolCall.id).map(({ key, toolCall: previewToolCall, blocks }) => (
                  <ToolPreviewAction key={key} toolCall={previewToolCall} sessionId={sessionId} turnBlocks={blocks} className="text-xs leading-[22px]" />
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
        <div>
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
      {SHOW_FILE_DELIVERY_CARDS && level === 1 && !isStreaming && (
        <FileDeliveryCards
          toolCalls={turnToolCalls}
          sessionId={sessionId}
          excludePaths={excludeDeliveredPaths}
        />
      )}
      {level === 1 && !isStreaming && finalMessageText ? (
        <MessageActions content={finalMessageText} className="-mt-1.5" />
      ) : null}
    </div>
  )
}

function sameStringSet(a?: ReadonlySet<string>, b?: ReadonlySet<string>) {
  if (a === b) return true
  if (!a || !b || a.size !== b.size) return false
  for (const item of a) {
    if (!b.has(item)) return false
  }
  return true
}

function areAssistantTurnBlockPropsEqual(prev: Props, next: Props) {
  return (
    prev.turnKey === next.turnKey &&
    prev.sessionId === next.sessionId &&
    prev.messages === next.messages &&
    prev.isStreaming === next.isStreaming &&
    prev.isReasoningRevealing === next.isReasoningRevealing &&
    prev.isLastTurn === next.isLastTurn &&
    prev.askAnswers === next.askAnswers &&
    prev.onAnswer === next.onAnswer &&
    prev.sessionStatus === next.sessionStatus &&
    prev.level === next.level &&
    prev.forceExpanded === next.forceExpanded &&
    sameStringSet(prev.excludeDeliveredPaths, next.excludeDeliveredPaths) &&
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
    <div className="flex flex-col gap-1">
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
        if (isWorkflowRunToolName(toolCall.name)) return null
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
  isReasoningRevealing = true,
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
  isReasoningRevealing?: boolean
  sessionId: string
  askAnswers?: Record<string, AskUserAnswerData>
  onAnswer?: (answer: string, toolCallId: string, answerData: AskUserAnswerData) => void
  sessionStatus?: string
  level: 1 | 2
  showToolDetails: boolean
  hideAskUserQuestions?: boolean
  hideMessageContentFor?: ChatMessage | null
  customization?: ChatViewCustomization
  turnToolCalls?: ToolCallInfo[]
}) {
  const isDeveloperMode = useChatRenderMode() === "developer"
  const latestReasoningIndex = isStreaming
    ? findLatestReasoningMessageIndex(messages)
    : -1

  return messages.map((message, index) =>
    isRenderableAssistantMessage(message, isStreaming && index === messages.length - 1)
      ? (() => {
          const isStreamingLastMessage = isStreaming && index === messages.length - 1
          const isReasoningStreamingLastMessage = isStreamingLastMessage && isReasoningRevealing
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
              className="flex flex-col gap-1"
            >
              {showReasoning && (
                <Reasoning
                  isStreaming={isReasoningStreamingLastMessage}
                  part="thinking"
                  className="blade-chat-thinking"
                >
                  <ReasoningTrigger
                    wordCount={reasoning.length}
                    className="gap-1 rounded-none p-0 text-xs leading-[22px]"
                  >
                    <span>{isReasoningStreamingLastMessage ? "正在思考" : "已思考"}</span>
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
                    compact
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
                  compact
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
    <div className="flex flex-col gap-1">
      {toolCalls.map((toolCall) => {
        if (isWorkflowRunToolName(toolCall.name)) return null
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
  compact = false,
}: {
  message: ChatMessage
  isStreaming: boolean
  sessionId: string
  reasoning?: string
  className?: string
  compact?: boolean
  toolCalls?: ToolCallInfo[]
}) {
  const renderAssistantText = useChatCustomization()?.renderers?.assistantText
  const effectiveToolCalls = toolCalls ?? message.tool_calls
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
  const customText = text
    ? renderAssistantText?.({ message, streaming: isStreaming, compact, sessionId })
    : undefined
  if (
    !text &&
    imageParts.length === 0 &&
    fileParts.length === 0 &&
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
      )}
      <MessageFileAttachmentList files={fileParts} />
      {text && customText != null ? (
        customText
      ) : text ? (
        <AssistantText
          text={text}
          isStreaming={isStreaming}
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
  isStreaming,
  sessionId,
  messageId,
  reasoning,
  className,
  citations,
}: {
  text: string
  isStreaming: boolean
  sessionId: string
  messageId?: string
  reasoning?: string
  className?: string
  citations?: ReturnType<typeof buildCitationsFromToolCalls>
}) {
  const session = useSessionHandle(sessionId)
  const sendMessage = useCallback(
    async (content: string) => {
      if (session) void sendToSession(session, content)
    },
    [session],
  )

  const cardCtx = useMemo<CardContextValue>(
    () => ({ sessionId, messageId, sendMessage }),
    [sessionId, messageId, sendMessage],
  )

  return (
    <div
      part="assistant-text"
      className={cn("blade-chat-assistant-text text-[15px] leading-8 text-[hsl(var(--foreground))]", className)}
    >
      <CardContext.Provider value={cardCtx}>
        <MarkdownContent
          mode={isStreaming ? "streaming" : "static"}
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

/** 一轮消息里引用到的记忆（按 id 去重，保持首次出现的顺序）。 */
export function collectMemoryRefs(messages: ChatMessage[]): MemoryRefInfo[] {
  const refs = new Map<number, MemoryRefInfo>()
  for (const message of messages) {
    for (const ref of message.memory_refs ?? []) if (!refs.has(ref.id)) refs.set(ref.id, ref)
  }
  return [...refs.values()]
}

export function MemoryRefsHint({ refs: rawRefs, className }: { refs: MemoryRefInfo[]; className?: string }) {
  const refs = Array.isArray(rawRefs) ? rawRefs : []
  const [expanded, setExpanded] = useState(false)
  const memoriesHref = useChatEnvironment().memoriesHref
  const hasSkill = refs.some((r) => r.skill_name)
  const label = hasSkill ? "参考了该技能的历史经验" : "参考了历史经验"

  return (
    <div
      part="memory-refs"
      className={cn("blade-chat-memory-refs relative z-[1] ml-1 w-[calc(100%-0.25rem)] max-w-[680px] self-start", className)}
    >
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
          {memoriesHref ? <a
            href={memoriesHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-7 self-start items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[hsl(var(--primary))] transition-colors hover:bg-[hsl(var(--primary)/0.08)]"
          >
            查看全部经验
            <ArrowUpRight size={12} aria-hidden="true" />
          </a> : null}
        </div>
      )}
    </div>
  )
}
