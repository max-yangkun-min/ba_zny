import { Ban, Bot, Check, ChevronRight, FileText, Loader2, MessageSquareMore, X } from "lucide-react"
import { useEffect, useMemo, useState, type ReactNode } from "react"
import { collectInlineToolUiCards } from "@blade-hq/agent-client"
import { isUiMeta } from "../../lib/ui-meta"
import { cn } from "@/lib/utils"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
  ThinkingBadge,
} from "../ai-elements/reasoning"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { chatTone, type ChatTone } from "./chat-theme"
import { ResourceIframe } from "./ResourceIframe"
import { ToolCallBlock } from "./ToolCallBlock"
import { type UserChatMessage, UserMessageBubble } from "./UserMessageBubble"
import { formatToolName, getToolDisplayLabel, getToolOutputTag } from "./display-utils"
import { findLatestReasoningMessageIndex } from "./reasoning-visibility"

interface Props {
  toolCall: ToolCallInfo
  sessionId: string
  reasoning?: string
  hideAskUserQuestions?: boolean
  /** 初始展开(工作流步骤卡默认摊开,老 #1841 体验);等待回答仍强制展开。 */
  defaultExpanded?: boolean
  /** 自定义卡头描述渲染(工作流用它把 {{ref}} 画成引用胶囊)。 */
  renderDescription?: (description: string) => ReactNode
}

type LoopStatus = "running" | "done" | "error" | "cancelled" | "awaiting_answer"

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_AGENT_LOOPS: Record<
  string,
  {
    toolCallId: string
    description: string
    status: "running" | "done" | "error" | "cancelled" | "awaiting_answer"
  }
> = {}

const COLLAPSED_SUMMARY_HIDDEN_TOOLS = new Set(["ReadSkill", "Read"])

type CompletedToolLabel = {
  key: string
  label: string
  kind: "file" | "tool"
}

function safeParseDescription(argsStr: string): string {
  try {
    return JSON.parse(argsStr)?.description ?? "子智能体"
  } catch {
    return "子智能体"
  }
}

function safeParsePrompt(argsStr: string): string {
  try {
    const prompt = JSON.parse(argsStr)?.prompt ?? ""
    const marker = "# 你的任务"
    const idx = prompt.indexOf(marker)
    if (idx >= 0) {
      return prompt.slice(idx + marker.length).trim()
    }
    return prompt
  } catch {
    return ""
  }
}

function stripFileExtension(fileName: string): string {
  return fileName.replace(/\.[^.]+$/, "")
}

export function AgentLoopBlock({
  toolCall,
  sessionId,
  reasoning,
  hideAskUserQuestions = false,
  defaultExpanded = false,
  renderDescription,
}: Props) {
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId] ?? EMPTY_AGENT_LOOPS)
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const askAnswers = useChatStore((state) => state.askAnswers[sessionId])

  const loopEntry = useMemo(() => {
    for (const [loopName, info] of Object.entries(agentLoops)) {
      if (info.toolCallId === toolCall.id) {
        return { loopName, info }
      }
    }
    return null
  }, [agentLoops, toolCall.id])

  const childMessages = useMemo(() => {
    if (!loopEntry) return []
    return messages.filter((message) => (message.loop_name ?? "root") === loopEntry.loopName)
  }, [loopEntry, messages])

  const loopToolCalls = useMemo(
    () => childMessages.flatMap((message) => message.tool_calls ?? []),
    [childMessages],
  )
  const visibleLoopToolCalls = useMemo(
    () => loopToolCalls.filter((childToolCall) => formatToolName(childToolCall.name) !== "Agent"),
    [loopToolCalls],
  )
  const hasAwaitingAnswer = useMemo(
    () => visibleLoopToolCalls.some((childToolCall) =>
      childToolCall.status === "awaiting_answer" && !askAnswers?.[childToolCall.id]),
    [visibleLoopToolCalls, askAnswers],
  )
  const [expanded, setExpanded] = useState(defaultExpanded || hasAwaitingAnswer)
  const completedToolLabels = useMemo<CompletedToolLabel[]>(
    () =>
      visibleLoopToolCalls
        .flatMap((childToolCall): CompletedToolLabel[] => {
          const isCompleted =
            childToolCall.status === "done" ||
            (childToolCall.status !== "pending" &&
              childToolCall.status !== "awaiting_answer" &&
              childToolCall.status !== "error" &&
              childToolCall.status !== "cancelled")
          if (!isCompleted) return []

          const outputTag = getToolOutputTag(childToolCall)
          if (outputTag) {
            const fileName = outputTag.label.replace(/^[^\s]+\s+/, "")
            return [
              {
                key: `${childToolCall.id}-${fileName}`,
                label: stripFileExtension(fileName),
                kind: "file",
              },
            ]
          }
          if (COLLAPSED_SUMMARY_HIDDEN_TOOLS.has(formatToolName(childToolCall.name))) {
            return []
          }
          return [
            {
              key: childToolCall.id,
              label: getToolDisplayLabel(childToolCall),
              kind: "tool",
            },
          ]
        }),
    [visibleLoopToolCalls],
  )
  const inlineToolUiBlocks = useMemo(
    () => collectInlineToolUiCards(childMessages),
    [childMessages],
  )
  useEffect(() => {
    if (hasAwaitingAnswer) {
      setExpanded(true)
    }
  }, [hasAwaitingAnswer])
  const toggleExpanded = () => setExpanded((value) => !value)

  const description = safeParseDescription(toolCall.arguments)
  const status: LoopStatus =
    hasAwaitingAnswer || (toolCall.status === "awaiting_answer" && visibleLoopToolCalls.length === 0)
      ? "awaiting_answer"
      : toolCall.status === "pending" || loopEntry?.info.status === "running"
        ? "running"
        : toolCall.status === "error" || loopEntry?.info.status === "error"
          ? "error"
          : toolCall.status === "cancelled" || loopEntry?.info.status === "cancelled"
            ? "cancelled"
            : "done"
  const latestReasoningIndex =
    status === "running" ? findLatestReasoningMessageIndex(childMessages) : -1
  const cardStyles = getLoopCardStyles(status)
  return (
    <div
      className={cn(
        "overflow-visible rounded-xl border border-[hsl(var(--border))] border-l-[3px] bg-[hsl(var(--card))]/50",
        cardStyles.borderClass,
      )}
    >
      {status === "running" || status === "awaiting_answer" ? (
        <>
          <div
            className={cn(
              "flex items-center gap-3 px-4 py-3 transition-colors",
              cardStyles.headerClass,
            )}
          >
            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
            >
              <span className="min-w-0 flex items-center gap-2">
                {status === "awaiting_answer" ? (
                  <MessageSquareMore size={14} className="shrink-0 text-[hsl(var(--swf-warning))] motion-safe:animate-pulse" />
                ) : (
                  <Bot size={14} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
                )}
                <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                  {renderDescription ? renderDescription(description) : description}
                  {status === "awaiting_answer" ? " — 等待回答" : ""}
                </span>
              </span>
            </button>
            {reasoning ? <ThinkingBadge reasoning={reasoning} variant="block" /> : null}
            <Bot
              size={14}
              className="shrink-0 text-[hsl(var(--muted-foreground))]/70"
              aria-label="子智能体"
            />
            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
            >
              <ChevronRight
                size={14}
                className={cn(
                  "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
                  expanded && "rotate-90",
                )}
              />
            </button>
          </div>
          {!expanded ? (
            <div className="flex flex-col gap-1 py-2">
              {visibleLoopToolCalls.length > 0 ? (
                visibleLoopToolCalls.slice(-1).map((childToolCall) => (
                  <ToolCallBlock
                    key={childToolCall.id}
                    toolCall={childToolCall}
                    sessionId={sessionId}
                    level={2}
                  />
                ))
              ) : (
                <div className="flex items-center gap-2 px-4 py-1 text-xs text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={12} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
                  <span>正在启动...</span>
                </div>
              )}
            </div>
          ) : status === "awaiting_answer" ? (
            <div className="flex flex-col gap-1 py-2">
              <div className="px-4 py-1 text-xs text-[hsl(var(--muted-foreground))]">
                请在下方子智能体对话中完成确认
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <>
          <div
            className={cn(
              "flex items-center gap-3 px-4 py-3 transition-colors",
              cardStyles.headerClass,
            )}
          >
            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
            >
              <span className="min-w-0 flex items-center gap-2">
                {/* 终态图标随状态走:失败/取消不能顶着绿勾报成功 */}
                {status === "error" ? (
                  <X size={14} className={cn("shrink-0", cardStyles.iconClass)} />
                ) : status === "cancelled" ? (
                  <Ban size={14} className={cn("shrink-0", cardStyles.iconClass)} />
                ) : (
                  <Check size={14} className="shrink-0 text-[hsl(var(--swf-success))]" />
                )}
                <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                  {renderDescription ? renderDescription(description) : description}
                </span>
              </span>
            </button>
            {reasoning ? <ThinkingBadge reasoning={reasoning} variant="block" /> : null}
            <Bot
              size={14}
              className="shrink-0 text-[hsl(var(--muted-foreground))]/70"
              aria-label="子智能体"
            />
            <button
              type="button"
              onClick={toggleExpanded}
              aria-expanded={expanded}
              className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--muted))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
            >
              <ChevronRight
                size={14}
                className={cn(
                  "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
                  expanded && "rotate-90",
                )}
              />
            </button>
          </div>
          {!expanded ? (
            <>
              <div className="flex flex-wrap gap-1.5 px-4 py-2">
                {completedToolLabels.length > 0 ? (
                  completedToolLabels.map((item) =>
                    item.kind === "file" ? (
                      <span
                        key={item.key}
                        className="inline-flex min-w-0 items-center gap-1 rounded-[6px] bg-[hsl(var(--muted))] px-2 py-0.5 text-xs font-medium text-[hsl(var(--secondary-foreground))]"
                        title={item.label}
                      >
                        <FileText size={12} className="shrink-0" aria-hidden="true" />
                        <span className="truncate">{item.label}</span>
                      </span>
                    ) : (
                      <span
                        key={item.key}
                        className="inline-flex items-center rounded-[6px] bg-[hsl(var(--muted))] px-2 py-0.5 text-xs font-medium text-[hsl(var(--secondary-foreground))]"
                      >
                        {item.label}
                      </span>
                    ),
                  )
                ) : (
                  <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无工具调用</span>
                )}
              </div>
              {inlineToolUiBlocks.length > 0 ? (
                <div className="flex flex-col gap-2 px-4 pb-3">
                  {inlineToolUiBlocks.map((block) => (
                    <ResourceIframe key={block.key} ui={block.card} sessionId={sessionId} />
                  ))}
                </div>
              ) : null}
            </>
          ) : null}
        </>
      )}
      {expanded && (
        <div className="border-t border-[hsl(var(--border))] py-2">
            {(() => {
              const taskPrompt = safeParsePrompt(toolCall.arguments)
              return taskPrompt ? (
                <details className="mx-3 mb-2 rounded-md bg-[hsl(var(--muted))]/40">
                  <summary className="cursor-pointer px-3 py-1.5 text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
                    任务
                  </summary>
                  <div className="px-3 pb-2">
                    <pre className="whitespace-pre-wrap text-[11px] leading-relaxed text-[hsl(var(--foreground))]">
                      {taskPrompt}
                    </pre>
                  </div>
                </details>
              ) : null
            })()}
            {childMessages.length > 0 ? (
              <div className="flex flex-col gap-3 px-3">
                {childMessages.map((message, index) =>
                  message.role === "assistant" ? (
                    <ExpandedChildAssistantMessage
                      key={message.entry_id ?? `${message.timestamp ?? "child"}-${index}`}
                      message={message}
                      sessionId={sessionId}
                      isStreaming={message.status === "streaming"}
                      showReasoning={status !== "running" || index === latestReasoningIndex}
                      hideAskUserQuestions={hideAskUserQuestions}
                    />
                  ) : message.role === "user" ? (
                    <ExpandedChildUserMessage
                      key={message.entry_id ?? `${message.timestamp ?? "user"}-${index}`}
                      message={message as UserChatMessage}
                    />
                  ) : message.role === "error" ? (
                    <div
                      key={message.entry_id ?? `${message.timestamp ?? "error"}-${index}`}
                      className="border-l-[2px] border-l-[hsl(var(--border))] px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]"
                    >
                      {typeof message.content === "string" ? message.content : "子智能体执行出错"}
                    </div>
                  ) : null,
                )}
              </div>
            ) : status === "running" ? (
              <div className="px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
                <Loader2 size={12} className="mr-1.5 inline animate-spin" />
                正在启动...
              </div>
            ) : toolCall.result ? (
              <pre className="max-h-[400px] overflow-auto px-3 py-2 whitespace-pre-wrap text-[11px] text-[hsl(var(--muted-foreground))]">
                {typeof toolCall.result === "string"
                  ? toolCall.result
                  : JSON.stringify(toolCall.result, null, 2)}
              </pre>
            ) : null}
        </div>
      )}
    </div>
  )
}

function ExpandedChildUserMessage({ message }: { message: UserChatMessage }) {
  return (
    <div className="pl-8">
      <UserMessageBubble message={message} />
    </div>
  )
}

function ExpandedChildAssistantMessage({
  message,
  sessionId,
  isStreaming,
  showReasoning,
  hideAskUserQuestions,
}: {
  message: ChatMessage
  sessionId: string
  isStreaming: boolean
  showReasoning: boolean
  hideAskUserQuestions: boolean
}) {
  const text =
    typeof message.content === "string"
      ? message.content.trim()
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
          .trim()
  const toolCalls = hideAskUserQuestions
    ? (message.tool_calls ?? []).filter(
        (toolCall) => formatToolName(toolCall.name) !== "AskUserQuestion",
      )
    : message.tool_calls ?? []
  const hasToolCalls = toolCalls.length > 0

  return (
    <div className="flex flex-col gap-2">
      {showReasoning && message.reasoning && (
        <Reasoning isStreaming={isStreaming}>
          <ReasoningTrigger wordCount={message.reasoning.length} />
          <ReasoningContent>{message.reasoning}</ReasoningContent>
        </Reasoning>
      )}
      {text ? (
        <ChildText
          text={text}
          isStreaming={isStreaming}
          sessionId={sessionId}
          reasoning={undefined}
        />
      ) : null}
      {hasToolCalls && (
        <div className="flex flex-col gap-2">
          {toolCalls.map((toolCall) =>
            formatToolName(toolCall.name) === "Agent" ? (
              <AgentLoopBlock
                key={toolCall.id}
                toolCall={toolCall}
                sessionId={sessionId}
                reasoning={undefined}
                hideAskUserQuestions={hideAskUserQuestions}
              />
            ) : (
              <ToolCallBlock
                key={toolCall.id}
                toolCall={toolCall}
                sessionId={sessionId}
                level={2}
                turnBlocks={message.blocks}
                reasoning={undefined}
              />
            ),
          )}
        </div>
      )}
      {message.blocks?.some((block) => block.type === "tool_ui") ? (
        <div className="flex flex-col gap-2">
          {message.blocks.map((block, index) =>
            block.type === "tool_ui" &&
            block.tool_call_id &&
            isUiMeta(block.content) &&
            block.content.target === "inline" ? (
              <div key={`${block.tool_call_id}-${index}`} className="ml-4">
                <ResourceIframe ui={block.content} sessionId={sessionId} />
              </div>
            ) : null,
          )}
        </div>
      ) : null}
    </div>
  )
}

function ChildText({
  text,
  isStreaming,
  sessionId,
  reasoning,
}: { text: string; isStreaming: boolean; sessionId: string; reasoning?: string }) {
  return (
    <div className="pl-8 text-[12px] leading-6 text-[hsl(var(--foreground))]">
      <MarkdownContent
        // 同 AssistantTurnBlock.tsx 的 AssistantText：只有真的还在实时接收
        // 内容时才用 streaming 模式，已结束的子 Agent 回复走 static 一次性
        // 解析，避免"疑似正在长成表格"的尾部段落因为没有更多块跟上而永久
        // 隐藏。
        mode={isStreaming ? "streaming" : "static"}
        sessionId={sessionId}
        className="prose prose-sm prose-invert inline max-w-none [&_li>p]:inline [&_p]:mb-2 [&_p:last-child]:mb-0 [&_p:last-child]:inline"
        controls={{ code: true }}
      >
        {text}
      </MarkdownContent>
      {isStreaming && (
        <span className="ml-0.5 inline-block h-[1em] w-[3px] animate-pulse rounded-sm bg-current opacity-60" />
      )}
      {reasoning ? <ThinkingBadge reasoning={reasoning} /> : null}
    </div>
  )
}

function getLoopCardStyles(status: LoopStatus) {
  const toneOf = (tone: ChatTone) => {
    const style = chatTone(tone)
    return { borderClass: style.border, headerClass: style.surface, iconClass: style.text }
  }

  if (status === "running") {
    return toneOf("running")
  }

  if (status === "awaiting_answer") {
    return toneOf("warning")
  }

  if (status === "cancelled") {
    return toneOf("warning")
  }

  if (status === "error") {
    return toneOf("danger")
  }

  return {
    borderClass: "border-l-[hsl(var(--primary))]",
    headerClass: "bg-[hsl(var(--primary)/0.05)]",
    iconClass: "text-[hsl(var(--primary))]",
  }
}
