import { Bot, Check, ChevronDown, ChevronRight, Loader2, X } from "lucide-react"
import { useMemo, useState } from "react"
import { getTextContent } from "../../lib/chat"
import { cn } from "../../lib/utils"
import type { ChatMessage, ToolCallInfo } from "../../schemas/message"
import { useChatStore } from "../../stores/chat-store"
import { ToolCallBlock } from "./ToolCallBlock"

const DEFAULT_VISIBLE_COUNT = 3

interface Props {
  toolCall: ToolCallInfo
  sessionId: string
}

function safeParseDescription(argsStr: string): string {
  try {
    return JSON.parse(argsStr)?.description ?? "子智能体"
  } catch {
    return "子智能体"
  }
}

export function AgentLoopBlock({ toolCall, sessionId }: Props) {
  const [expanded, setExpanded] = useState(false)

  const agentLoops = useChatStore((s) => s.agentLoops[sessionId] ?? {})
  const messages = useChatStore((s) => s.messages[sessionId] ?? [])

  // Find the matching loop by toolCallId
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
    return messages.filter((msg) => (msg.loop_name ?? "root") === loopEntry.loopName)
  }, [messages, loopEntry])

  const description = safeParseDescription(toolCall.arguments)
  const status = loopEntry?.info.status ?? (toolCall.status === "pending" ? "running" : "done")
  const isRunning = status === "running"

  const visibleMessages = expanded ? childMessages : childMessages.slice(-DEFAULT_VISIBLE_COUNT)
  const hasMore = childMessages.length > DEFAULT_VISIBLE_COUNT

  const statusBadge =
    status === "running" ? (
      <span className="flex items-center gap-1 rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] text-blue-400">
        <Loader2 size={10} className="animate-spin" />
        <span>运行中</span>
      </span>
    ) : status === "error" ? (
      <span className="flex items-center gap-1 rounded-full bg-[hsl(var(--destructive)/0.1)] px-2 py-0.5 text-[10px] text-[hsl(var(--destructive))]">
        <X size={10} />
        <span>错误</span>
      </span>
    ) : status === "cancelled" ? (
      <span className="flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-400">
        <X size={10} />
        <span>已中断</span>
      </span>
    ) : (
      <span className="flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-400">
        <Check size={10} />
        <span>完成</span>
      </span>
    )

  return (
    <div
      className={cn(
        "ml-4 overflow-hidden rounded-2xl border bg-[hsl(var(--card)/0.65)] text-xs",
        isRunning ? "border-blue-500/30" : "border-[hsl(var(--border))]",
      )}
    >
      {/* Panel header */}
      <div className="flex items-center gap-2 px-3 py-2">
        <Bot size={14} className="text-[hsl(var(--muted-foreground))]" />
        {statusBadge}
        <span className="font-medium text-[hsl(var(--foreground))]">{description}</span>
      </div>

      {/* Child loop content */}
      {childMessages.length > 0 && (
        <div className="border-t border-[hsl(var(--border))] px-2 py-2">
          {!expanded && hasMore && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="mb-2 flex items-center gap-1 px-1 text-[10px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
            >
              <ChevronRight size={10} />
              <span>展开全部（共 {childMessages.length} 条消息）</span>
            </button>
          )}
          {expanded && hasMore && (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="mb-2 flex items-center gap-1 px-1 text-[10px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors"
            >
              <ChevronDown size={10} />
              <span>收起（仅显示最近 {DEFAULT_VISIBLE_COUNT} 条）</span>
            </button>
          )}
          <div className="flex flex-col gap-1.5">
            {visibleMessages.map((message, index) => (
              <ChildMessageBlock
                key={message.entry_id ?? `${message.timestamp ?? "msg"}-${index}`}
                message={message}
                sessionId={sessionId}
              />
            ))}
            {isRunning && childMessages.length > 0 && (
              <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2 text-[11px] text-[hsl(var(--muted-foreground))]">
                <Loader2 size={12} className="mr-1.5 inline animate-spin" />
                正在执行...
              </div>
            )}
          </div>
        </div>
      )}

      {/* Empty state while running */}
      {childMessages.length === 0 && isRunning && (
        <div className="border-t border-[hsl(var(--border))] px-3 py-3 text-[hsl(var(--muted-foreground))]">
          <Loader2 size={12} className="inline animate-spin mr-1.5" />
          正在启动...
        </div>
      )}

      {/* Result summary when done and no child content is available */}
      {childMessages.length === 0 && !isRunning && toolCall.result && (
        <div className="border-t border-[hsl(var(--border))] px-3 py-2 text-[hsl(var(--muted-foreground))] truncate">
          {toolCall.result}
        </div>
      )}
    </div>
  )
}

function ChildMessageBlock({ message, sessionId }: { message: ChatMessage; sessionId: string }) {
  const content = getTextContent(message.content).trim()

  return (
    <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 py-2">
      {message.reasoning && (
        <div className="mb-2 whitespace-pre-wrap text-[10px] text-[hsl(var(--muted-foreground))]">
          {message.reasoning}
        </div>
      )}
      {content && (
        <div className="mb-2 whitespace-pre-wrap text-[11px] text-[hsl(var(--foreground))]">
          {content}
        </div>
      )}
      {message.tool_calls && message.tool_calls.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {message.tool_calls.map((tc) => (
            <ToolCallBlock key={tc.id} toolCall={tc} sessionId={sessionId} />
          ))}
        </div>
      )}
    </div>
  )
}
