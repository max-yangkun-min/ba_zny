import { Bot, Check, ChevronRight, Loader2, X } from "lucide-react"
import { useMemo, useState } from "react"
import { cn } from "../../lib/utils"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { MarkdownContent } from "../markdown/MarkdownContent"
import { ToolCallBlock } from "./ToolCallBlock"
import { type UserChatMessage, UserMessageBubble } from "./UserMessageBubble"
import {
  countPendingToolCalls,
  countSuccessfulToolCalls,
  formatToolCallCount,
  getFinishTaskTitle,
  getLatestPendingToolName,
  summarizeToolCalls,
} from "./display-utils"

interface Props {
  toolCall: ToolCallInfo
  sessionId: string
}

type LoopStatus = "running" | "done" | "error" | "cancelled"

const EMPTY_MESSAGES: ChatMessage[] = []
const EMPTY_AGENT_LOOPS: Record<
  string,
  { toolCallId: string; description: string; status: "running" | "done" | "error" }
> = {}

function safeParseDescription(argsStr: string): string {
  try {
    return JSON.parse(argsStr)?.description ?? "子智能体"
  } catch {
    return "子智能体"
  }
}

export function AgentLoopBlock({ toolCall, sessionId }: Props) {
  const [expanded, setExpanded] = useState(false)

  const agentLoops = useChatStore((state) => state.agentLoops[sessionId] ?? EMPTY_AGENT_LOOPS)
  const messages = useChatStore((state) => state.messages[sessionId] ?? EMPTY_MESSAGES)
  const isStreaming = useChatStore((state) => state.isStreaming[sessionId] ?? false)
  const streamingText = useChatStore((state) => state.streamingText[sessionId] ?? "")
  const streamingReasoning = useChatStore((state) => state.streamingReasoning[sessionId] ?? "")
  const streamingLoopName = useChatStore((state) => state.streamingLoopName[sessionId] ?? "root")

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
    const next = messages.filter((message) => (message.loop_name ?? "root") === loopEntry.loopName)
    if (isStreaming && streamingLoopName === loopEntry.loopName) {
      next.push({
        role: "assistant",
        content: streamingText,
        ...(streamingReasoning ? { reasoning: streamingReasoning } : {}),
        loop_name: loopEntry.loopName,
      })
    }
    return next
  }, [isStreaming, loopEntry, messages, streamingLoopName, streamingReasoning, streamingText])

  const loopToolCalls = useMemo(
    () => childMessages.flatMap((message) => message.tool_calls ?? []),
    [childMessages],
  )

  const description = safeParseDescription(toolCall.arguments)
  const status =
    loopEntry?.info.status === "error" && toolCall.status === "cancelled"
      ? "cancelled"
      : (loopEntry?.info.status ??
        (toolCall.status === "pending"
          ? "running"
          : toolCall.status === "cancelled"
            ? "cancelled"
            : toolCall.status === "error"
              ? "error"
              : "done"))
  const tone = getLoopTone(status)
  const toneClass =
    tone === "red"
      ? "border-l-red-500"
      : tone === "blue"
        ? "border-l-blue-500"
        : "border-l-emerald-500"
  const badgeClass =
    tone === "red" ? "text-red-300" : tone === "blue" ? "text-blue-300" : "text-emerald-300"
  const statusLabel =
    status === "running"
      ? "运行中"
      : status === "error"
        ? "错误"
        : status === "cancelled"
          ? "已中断"
          : "完成"
  const completedCount = countSuccessfulToolCalls(loopToolCalls)
  const pendingCount = status === "running" ? countPendingToolCalls(loopToolCalls) : 0
  const totalCount = completedCount + pendingCount
  const summaryTags = summarizeToolCalls(loopToolCalls)
  const finishTitle = getFinishTaskTitle(loopToolCalls)
  const pendingToolName = status === "running" ? getLatestPendingToolName(loopToolCalls) : null

  return (
    <div className="ml-4">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className={cn(
          "flex w-full flex-wrap items-center gap-2 border-l-[4px] px-3 py-2.5 text-left transition-colors hover:bg-white/3",
          toneClass,
          expanded && "bg-[#0D0D12]/70",
        )}
      >
        <ChevronRight size={12} className={cn("transition-transform", expanded && "rotate-90")} />
        <Bot size={13} className="text-[hsl(var(--foreground))]" />
        <span className={cn("flex items-center gap-1 font-mono text-[10px]", badgeClass)}>
          {status === "running" ? (
            <Loader2 size={10} className="animate-spin" />
          ) : status === "error" || status === "cancelled" ? (
            <X size={10} />
          ) : (
            <Check size={10} />
          )}
          <span>{statusLabel}</span>
        </span>
        <span className="truncate font-mono text-[12px] text-[hsl(var(--foreground))]">
          {description}
        </span>
        {finishTitle && status !== "running" && (
          <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            "{finishTitle}"
          </span>
        )}
        {totalCount > 0 && (
          <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            {formatToolCallCount(totalCount)}
          </span>
        )}
        {summaryTags.map((tag) => (
          <span
            key={tag.key}
            className={cn(
              "inline-flex items-center rounded-md border px-2 py-0.5 font-mono text-[10px]",
              tag.tone === "blue"
                ? "border-blue-500/30 bg-blue-500/10 text-blue-200"
                : "border-emerald-500/25 bg-emerald-500/10 text-emerald-200",
            )}
          >
            {tag.label}
          </span>
        ))}
        {pendingToolName && (
          <span className="font-mono text-[10px] text-blue-300">{pendingToolName}(执行中)</span>
        )}
      </button>

      {expanded && (
        <div className="ml-4 bg-[#0D0D12] py-2">
          {childMessages.length > 0 ? (
            <div className="flex flex-col gap-3 px-3">
              {childMessages.map((message, index) =>
                message.role === "assistant" ? (
                  <ExpandedChildAssistantMessage
                    key={message.entry_id ?? `${message.timestamp ?? "child"}-${index}`}
                    message={message}
                    sessionId={sessionId}
                    isStreaming={isStreaming && index === childMessages.length - 1}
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
              {toolCall.result}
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
      {message.reasoning && <ChildReasoningDisclosure reasoning={message.reasoning} />}
      {text ? <ChildText text={text} isStreaming={isStreaming} /> : null}
      {!text && isStreaming && (
        <span className="pl-8 text-[12px] text-[hsl(var(--muted-foreground))]">正在生成...</span>
      )}
      {message.tool_calls && message.tool_calls.length > 0 && (
        <div className="flex flex-col gap-2">
          {message.tool_calls.map((toolCall) =>
            toolCall.name === "Agent" ? (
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

function ChildReasoningDisclosure({ reasoning }: { reasoning: string }) {
  const [open, setOpen] = useState(false)

  return (
    <div className="flex flex-col gap-1 pl-8">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="inline-flex w-fit items-center gap-2 py-1 text-[11px] text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
      >
        <ChevronRight size={11} className={cn("transition-transform", open && "rotate-90")} />
        <span>思考过程</span>
      </button>
      {open && (
        <div className="border-l border-[hsl(var(--border))] pl-3 text-[11px] text-[hsl(var(--muted-foreground))]">
          <MarkdownContent
            className="prose prose-sm prose-invert max-w-none [&_li>p]:inline [&_p]:mb-2 [&_p:last-child]:mb-0"
            controls={{ code: true }}
          >
            {reasoning}
          </MarkdownContent>
        </div>
      )}
    </div>
  )
}

function ChildText({ text, isStreaming }: { text: string; isStreaming: boolean }) {
  return (
    <div className="pl-8 text-[12px] leading-6 text-[hsl(var(--foreground))]">
      <MarkdownContent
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

function getLoopTone(status: LoopStatus) {
  if (status === "running") return "blue"
  if (status === "cancelled") return "red"
  if (status === "error") return "red"
  return "emerald"
}
