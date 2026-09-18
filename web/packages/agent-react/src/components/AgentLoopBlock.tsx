import type { ToolCallInfo } from "@blade-hq/agent-client"
import { AgentTaskCard, type AgentTaskStatus } from "./AgentTaskCard"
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

/** SDK receives the parent tool status and result; child-stream hosts supply card content separately. */
export function AgentLoopBlock({ toolCall, className }: Props) {
  const status: AgentTaskStatus = toolCall.status === "awaiting_answer" ? "waiting_input"
    : toolCall.status === "pending" ? "running"
    : toolCall.status === "error" ? "failed"
    : toolCall.status === "cancelled" ? "cancelled" : "completed"
  return (
    <AgentTaskCard title={parseAgentDescription(toolCall.arguments)} status={status} className={className}>
      {toolCall.result != null ? (
        <div className="max-h-[400px] overflow-auto whitespace-pre-wrap break-words text-xs text-[hsl(var(--muted-foreground))]">
          {formatToolResult(toolCall.result)}
        </div>
      ) : (
        <p className="text-xs text-[hsl(var(--muted-foreground))]">
          {status === "waiting_input" ? "请回答对话中的问题，子智能体会继续处理。" : status === "running" ? "子智能体正在处理任务。" : "暂无执行结果。"}
        </p>
      )}
    </AgentTaskCard>
  )
}
