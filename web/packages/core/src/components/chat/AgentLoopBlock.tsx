import { Bot, Check, ChevronRight, Loader2, MessageSquareMore, X } from "lucide-react"
import { useEffect, useMemo, useState } from "react"
import { cn } from "../../lib/utils"
import { inferToolStatus, type ChatMessage, type ToolCallInfo } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { Reasoning, ReasoningContent, ReasoningTrigger } from "../ai-elements/reasoning"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { ToolCallBlock } from "./ToolCallBlock"
import { type UserChatMessage, UserMessageBubble } from "./UserMessageBubble"
import { formatToolName, getToolDisplayLabel } from "./display-utils"

interface Props {
  toolCall: ToolCallInfo
  sessionId: string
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

function safeParseDescription(argsStr: string): string {
  try {
    return JSON.parse(argsStr)?.description ?? "子智能体"
  } catch {
    return "子智能体"
  }
}

export function AgentLoopBlock({ toolCall, sessionId }: Props) {
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId] ?? EMPTY_AGENT_LOOPS)
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)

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
    () => visibleLoopToolCalls.some((childToolCall) => childToolCall.status === "awaiting_answer"),
    [visibleLoopToolCalls],
  )
  const [expanded, setExpanded] = useState(hasAwaitingAnswer)
  const completedToolLabels = useMemo(
    () =>
      visibleLoopToolCalls
        .filter(
          (childToolCall) =>
            childToolCall.status === "done" ||
            (childToolCall.status !== "pending" &&
              childToolCall.status !== "awaiting_answer" &&
              childToolCall.status !== "error" &&
              childToolCall.status !== "cancelled"),
        )
        .map((childToolCall) => getToolDisplayLabel(childToolCall)),
    [visibleLoopToolCalls],
  )
  useEffect(() => {
    if (hasAwaitingAnswer) {
      setExpanded(true)
    }
  }, [hasAwaitingAnswer])

  const description = safeParseDescription(toolCall.arguments)
  const status =
    hasAwaitingAnswer
      ? "awaiting_answer"
      : loopEntry?.info.status === "error" && toolCall.status === "cancelled"
      ? "cancelled"
      : (loopEntry?.info.status ??
        (toolCall.status === "pending"
          ? "running"
          : toolCall.status === "awaiting_answer"
            ? "awaiting_answer"
          : toolCall.status === "cancelled"
            ? "cancelled"
            : toolCall.status === "error"
              ? "error"
              : "done"))
  const cardStyles = getLoopCardStyles(status)
  return (
    <div
      className={cn(
        "ml-4 overflow-hidden rounded-xl border border-[hsl(var(--border))] border-l-[3px] bg-[hsl(var(--card))]/50",
        cardStyles.borderClass,
      )}
    >
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        className="w-full text-left"
      >
        {status === "running" || status === "awaiting_answer" ? (
          <>
            <div
              className={cn(
                "flex items-center justify-between gap-3 px-4 py-3 transition-colors",
                cardStyles.headerClass,
              )}
            >
              <div className="min-w-0 flex items-center gap-2">
                {status === "awaiting_answer" ? (
                  <MessageSquareMore size={14} className="shrink-0 text-amber-500" />
                ) : (
                  <Bot size={14} className="shrink-0 text-blue-500" />
                )}
                <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                  {description}
                  {status === "awaiting_answer" ? " — 等待回答" : ""}
                </span>
              </div>
              <ChevronRight
                size={14}
                className={cn(
                  "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
                  expanded && "rotate-90",
                )}
              />
            </div>
            <div className="py-2">
              {visibleLoopToolCalls.length > 0 ? (
                visibleLoopToolCalls.map((childToolCall, tcIndex) => {
                  const childStatus = getChildToolCallStatus(childToolCall)

                  return (
                    <div
                      key={`${tcIndex}-${childToolCall.id}`}
                      className="flex items-center gap-2 px-4 py-1 text-xs text-[hsl(var(--foreground))]"
                    >
                      {childStatus === "pending" ? (
                        <Loader2 size={12} className="shrink-0 animate-spin text-blue-500" />
                      ) : childStatus === "awaiting_answer" ? (
                        <MessageSquareMore size={12} className="shrink-0 text-amber-500" />
                      ) : childStatus === "error" ? (
                        <X size={12} className="shrink-0 text-red-500" />
                      ) : childStatus === "cancelled" ? (
                        <X size={12} className="shrink-0 text-amber-500" />
                      ) : (
                        <Check size={12} className="shrink-0 text-emerald-500" />
                      )}
                      <span className="min-w-0 truncate">
                        {getToolDisplayLabel(childToolCall)}
                        {childStatus === "pending"
                          ? "..."
                          : childStatus === "awaiting_answer"
                            ? " (等待回答)"
                          : childStatus === "error"
                            ? " (失败)"
                            : childStatus === "cancelled"
                              ? " (已中断)"
                              : ""}
                      </span>
                    </div>
                  )
                })
              ) : (
                <div className="flex items-center gap-2 px-4 py-1 text-xs text-[hsl(var(--muted-foreground))]">
                  <Loader2 size={12} className="shrink-0 animate-spin text-blue-500" />
                  <span>正在启动...</span>
                </div>
              )}
            </div>
          </>
        ) : (
          <>
            <div
              className={cn(
                "flex items-center justify-between gap-3 px-4 py-3 transition-colors",
                cardStyles.headerClass,
              )}
            >
              <div className="min-w-0 flex items-center gap-2">
                {status === "done" ? (
                  <Check size={14} className="shrink-0 text-emerald-500" />
                ) : (
                  <X size={14} className={cn("shrink-0", cardStyles.iconClass)} />
                )}
                <span className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                  {description}
                  {status === "cancelled" ? " — 已中断" : status === "error" ? " — 出错" : ""}
                </span>
              </div>
              <ChevronRight
                size={14}
                className={cn(
                  "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
                  expanded && "rotate-90",
                )}
              />
            </div>
            <div className="flex flex-wrap gap-1.5 px-4 py-2">
              {completedToolLabels.length > 0 ? (
                completedToolLabels.map((label, i) => (
                  <span
                    key={`${i}-${label}`}
                    className="inline-flex items-center rounded-md border border-[hsl(var(--primary)/0.25)] bg-[hsl(var(--primary)/0.1)] px-2 py-0.5 text-[10px] text-[hsl(var(--primary))]"
                  >
                    {label}
                  </span>
                ))
              ) : (
                <span className="text-xs text-[hsl(var(--muted-foreground))]">暂无工具调用</span>
              )}
            </div>
          </>
        )}
      </button>

      {expanded && (
        <div className="border-t border-[hsl(var(--border))] py-2">
          {childMessages.length > 0 ? (
            <div className="flex flex-col gap-3 px-3">
              {childMessages.map((message, index) =>
                message.role === "assistant" ? (
                  <ExpandedChildAssistantMessage
                    key={message.entry_id ?? `${message.timestamp ?? "child"}-${index}`}
                    message={message}
                    sessionId={sessionId}
                    isStreaming={message.status === "streaming"}
                  />
                ) : message.role === "user" ? (
                  <ExpandedChildUserMessage
                    key={message.entry_id ?? `${message.timestamp ?? "user"}-${index}`}
                    message={message as UserChatMessage}
                  />
                ) : message.role === "error" ? (
                  <div
                    key={message.entry_id ?? `${message.timestamp ?? "error"}-${index}`}
                    className="border-l-[2px] border-l-red-500 px-3 py-2 text-[11px] text-red-200"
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
}: {
  message: ChatMessage
  sessionId: string
  isStreaming: boolean
}) {
  const text =
    typeof message.content === "string"
      ? message.content.trim()
      : message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("")
          .trim()

  return (
    <div className="flex flex-col gap-2">
      {message.reasoning && (
        <Reasoning defaultOpen={false}>
          <ReasoningTrigger />
          <ReasoningContent>{message.reasoning}</ReasoningContent>
        </Reasoning>
      )}
      {text ? <ChildText text={text} isStreaming={isStreaming} /> : null}
      {!text && isStreaming && (
        <span className="pl-8 text-[12px] text-[hsl(var(--muted-foreground))]">正在生成...</span>
      )}
      {message.tool_calls && message.tool_calls.length > 0 && (
        <div className="flex flex-col gap-2">
          {message.tool_calls.map((toolCall) =>
            formatToolName(toolCall.name) === "Agent" ? (
              <AgentLoopBlock key={toolCall.id} toolCall={toolCall} sessionId={sessionId} />
            ) : (
              <ToolCallBlock
                key={toolCall.id}
                toolCall={toolCall}
                sessionId={sessionId}
                level={2}
              />
            ),
          )}
        </div>
      )}
    </div>
  )
}

function ChildText({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  return (
    <div className="pl-8 text-[12px] leading-6 text-[hsl(var(--foreground))]">
      <MarkdownContent
        mode="streaming"
        className="prose prose-sm prose-invert max-w-none [&_li>p]:inline [&_p]:mb-2 [&_p:last-child]:mb-0"
        controls={{ code: true }}
      >
        {text}
      </MarkdownContent>
      {isStreaming && (
        <span className="ml-0.5 inline-block h-[1em] w-[3px] animate-pulse rounded-sm bg-current opacity-60" />
      )}
    </div>
  )
}

function getLoopCardStyles(status: LoopStatus) {
  if (status === "running") {
    return {
      borderClass: "border-l-blue-500",
      headerClass: "bg-blue-500/5",
      iconClass: "text-blue-500",
    }
  }

  if (status === "awaiting_answer") {
    return {
      borderClass: "border-l-amber-500",
      headerClass: "bg-amber-500/5",
      iconClass: "text-amber-500",
    }
  }

  if (status === "cancelled") {
    return {
      borderClass: "border-l-amber-500",
      headerClass: "bg-amber-500/5",
      iconClass: "text-amber-500",
    }
  }

  if (status === "error") {
    return {
      borderClass: "border-l-red-500",
      headerClass: "bg-red-500/5",
      iconClass: "text-red-500",
    }
  }

  return {
    borderClass: "border-l-[hsl(var(--primary))]",
    headerClass: "bg-[hsl(var(--primary)/0.05)]",
    iconClass: "text-[hsl(var(--primary))]",
  }
}

function getChildToolCallStatus(toolCall: ToolCallInfo): NonNullable<ToolCallInfo["status"]> {
  if (toolCall.status) return toolCall.status
  if (toolCall.result != null) return inferToolStatus(typeof toolCall.result === "string" ? toolCall.result : "")
  return "done"
}
