import type { ToolCallInfo } from "@blade-hq/agent-client"
import { Bot, Check, ChevronRight, Loader2, X } from "lucide-react"
import { useState } from "react"
import { cn } from "../lib/utils"
import { formatToolDuration, formatToolResult } from "./display-utils"

interface Props {
  toolCall: ToolCallInfo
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

/**
 * 子智能体（fork Agent）状态块的 SDK 简化版：只展示描述、状态与最终结果，
 * 不再嵌套渲染子循环的完整消息流（那是第一方界面的能力）。
 */
export function AgentLoopBlock({ toolCall }: Props) {
  const [expanded, setExpanded] = useState(false)
  const description = parseAgentDescription(toolCall.arguments)
  const running = toolCall.status === "pending" || toolCall.status === "awaiting_answer"
  const failed = toolCall.status === "error" || toolCall.status === "cancelled"

  return (
    <div className="blade-chat-agent-loop ml-4 text-xs">
      <div
        className={cn(
          "border-l-[3px] flex items-center gap-2 px-3 py-2",
          failed
            ? "border-l-[hsl(var(--muted-foreground)/0.5)]"
            : running
              ? "border-l-blue-500"
              : "border-l-[hsl(var(--primary))]",
        )}
      >
        <button
          type="button"
          onClick={() => setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left transition-colors hover:bg-white/3 focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
          aria-expanded={expanded}
        >
          <ChevronRight
            size={11}
            className={cn(
              "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
              expanded && "rotate-90",
            )}
          />
          <Bot size={12} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
          <span
            className={cn(
              "flex shrink-0 items-center gap-1 text-[10px]",
              failed
                ? "text-[hsl(var(--muted-foreground))]"
                : running
                  ? "text-blue-300"
                  : "text-[hsl(var(--primary))]",
            )}
          >
            {running ? (
              <Loader2 size={11} className="animate-spin" />
            ) : failed ? (
              <X size={11} />
            ) : (
              <Check size={11} />
            )}
            <span>{running ? "执行中" : failed ? "已终止" : "完成"}</span>
          </span>
          <span className="min-w-0 flex-1 truncate font-medium text-[hsl(var(--foreground))]">
            子智能体：{description}
          </span>
        </button>
        {typeof toolCall.duration_ms === "number" && toolCall.duration_ms > 0 && (
          <span className="shrink-0 font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            {formatToolDuration(toolCall.duration_ms)}
          </span>
        )}
      </div>
      {expanded && toolCall.result != null && (
        <div className="ml-4 mt-1 rounded-xl bg-[hsl(var(--card))] px-3 py-3">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            结果
          </div>
          <pre className="max-h-[400px] overflow-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-2 font-mono text-[11px] text-[hsl(var(--foreground))]">
            {formatToolResult(toolCall.result)}
          </pre>
        </div>
      )}
    </div>
  )
}
