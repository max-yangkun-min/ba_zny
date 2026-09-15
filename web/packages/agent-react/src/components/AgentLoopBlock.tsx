import type { ToolCallInfo } from "@blade-hq/agent-client"
import { Bot, ChevronRight, CircleAlert, Loader2, X } from "lucide-react"
import { useState } from "react"
import { cn } from "../lib/utils"
import { formatToolResult } from "./display-utils"

interface Props {
  toolCall: ToolCallInfo
  className?: string
}

function parseAgentDescription(argumentsJson: string): string {
  try {
    const parsed = JSON.parse(argumentsJson)
    return typeof parsed?.description === "string" && parsed.description
      ? parsed.description
      : "子智能体"
  } catch {
    return "子智能体"
  }
}

/** SDK 没有第一方子循环消息流，只保留轻量意图行和可展开的最终结果。 */
export function AgentLoopBlock({ toolCall, className }: Props) {
  const [expanded, setExpanded] = useState(false)
  const description = parseAgentDescription(toolCall.arguments)
  const running = toolCall.status === "pending" || toolCall.status === "awaiting_answer"
  const failed = toolCall.status === "error" || toolCall.status === "cancelled"
  const hasResult = toolCall.result != null
  const iconClass = cn(
    "size-3.5 shrink-0",
    failed ? "text-red-500" : "text-[hsl(var(--muted-foreground))]",
  )

  return (
    <div part="agent-loop" className={cn("blade-chat-agent-loop ml-4 text-xs leading-[22px]", className)}>
      <button
        type="button"
        onClick={() => hasResult && setExpanded(!expanded)}
        disabled={!hasResult}
        aria-expanded={hasResult ? expanded : undefined}
        data-testid="execution-tool-intent"
        className={cn(
          "flex min-w-0 items-center gap-1 py-1.5 text-left",
          hasResult && "cursor-pointer hover:text-[hsl(var(--foreground))]",
          failed ? "text-red-500" : "text-[hsl(var(--muted-foreground))]",
        )}
        title={`子任务：${description}`}
      >
        {running ? (
          <Loader2 className={cn(iconClass, "animate-spin")} aria-hidden="true" />
        ) : toolCall.status === "error" ? (
          <CircleAlert className={iconClass} aria-hidden="true" />
        ) : toolCall.status === "cancelled" ? (
          <X className={iconClass} aria-hidden="true" />
        ) : (
          <Bot className={iconClass} aria-hidden="true" />
        )}
        <span className="min-w-0 truncate">子任务：{description}</span>
        {hasResult ? (
          <ChevronRight
            size={14}
            style={{ transitionDuration: "260ms", transitionTimingFunction: "cubic-bezier(0.25, 0.1, 0.25, 1)" }}
            className={cn(
              "shrink-0 transition-transform",
              expanded && "rotate-90",
            )}
            aria-hidden="true"
          />
        ) : null}
      </button>
      {expanded && hasResult ? (
        <div className="ml-[18px] mt-1.5 max-h-[400px] overflow-auto whitespace-pre-wrap text-xs leading-[22px] text-[hsl(var(--muted-foreground))]">
          {formatToolResult(toolCall.result)}
        </div>
      ) : null}
    </div>
  )
}
