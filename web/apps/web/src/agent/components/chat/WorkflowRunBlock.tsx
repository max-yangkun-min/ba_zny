import { ChevronRight, Loader2, Workflow } from "lucide-react"
import { useMemo, useState } from "react"
import { cn } from "../../lib/utils"
import type { ToolCallInfo } from "../../schemas/message"
import { type AgentLoopInfo, type WorkflowRunState, useChatStore } from "../../stores/chat-store"
import { AgentLoopBlock } from "./AgentLoopBlock"

interface Props {
  /** 触发这次运行的 workflow:run 工具调用。 */
  toolCall: ToolCallInfo
  sessionId: string
}

const EMPTY_AGENT_LOOPS: Record<string, AgentLoopInfo> = {}

const STEP_KIND_LABEL: Record<string, string> = {
  step: "步骤",
  choice: "条件",
  parallel: "并行",
}

/** 工作流步骤 fork 没有真父工具调用,合成一个最小 ToolCallInfo 喂 AgentLoopBlock。
 * id 用 loopName——AgentLoopBlock 靠 info.toolCallId === toolCall.id 找回子消息,
 * 而 rebuildAgentLoops 已把工作流 loop 的 toolCallId 也设成 loopName,两边对上。 */
function synthToolCall(loopName: string, info: AgentLoopInfo): ToolCallInfo {
  return {
    id: loopName,
    name: "Agent",
    arguments: JSON.stringify({ description: info.description }),
    status: info.status === "running" ? "pending" : "done",
  }
}

function resultText(result: unknown): string {
  return typeof result === "string" ? result.trim() : ""
}

/** 历史会话没有实时事件(run state 缺失),工作流名从工具参数兜底。 */
function nameFromArguments(argumentsJson: string): string {
  try {
    const name = JSON.parse(argumentsJson)?.name
    return typeof name === "string" ? name : ""
  } catch {
    return ""
  }
}

/**
 * 「工作流运行」块:把一次 workflow:run 的执行呈现成一张可折叠卡——
 * 上半时间线(步骤/条件/并行 + wf.log 输出,来自后端流式解析 stdout 推的事件),
 * 下半子智能体卡(每个 agent 步骤 fork 复用 AgentLoopBlock 显示完整子对话)。
 * 重载历史会话时实时事件已不在,时间线可能为空,但子智能体卡和最终输出仍从持久化 turns 还原。
 */
export function WorkflowRunBlock({ toolCall, sessionId }: Props) {
  const run = useChatStore((state): WorkflowRunState | undefined => {
    const runs = state.workflowRuns[sessionId]
    if (!runs) return undefined
    return Object.values(runs).find((candidate) => candidate.toolCallId === toolCall.id)
  })
  const agentLoops = useChatStore((state) => state.agentLoops[sessionId] ?? EMPTY_AGENT_LOOPS)
  const [collapsed, setCollapsed] = useState(false)

  const stepLoops = useMemo(
    () =>
      Object.entries(agentLoops)
        .filter(([, info]) => info.workflowRunId === toolCall.id)
        .map(([loopName, info]) => ({ loopName, info })),
    [agentLoops, toolCall.id],
  )

  const status =
    run?.status ??
    (toolCall.status === "error"
      ? "error"
      : toolCall.status === "cancelled"
        ? "cancelled"
        : toolCall.status === "pending"
          ? "running"
          : "done")
  const running = status === "running"
  const entries = run?.entries ?? []
  const stepCount = entries.filter((entry) => entry.kind === "step").length || stepLoops.length
  const output = resultText(toolCall.result)
  const title = run?.name || nameFromArguments(toolCall.arguments) || "工作流"

  const statusSummary = running
    ? `进行中 · ${stepCount} 步`
    : status === "error"
      ? `失败 · ${stepCount} 步`
      : status === "cancelled"
        ? `已取消 · ${stepCount} 步`
        : `已完成 · ${stepCount} 步`

  return (
    <div className="msg-animate overflow-hidden rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]/50">
      <button
        type="button"
        onClick={() => setCollapsed((value) => !value)}
        aria-expanded={!collapsed}
        className="flex w-full items-center gap-2 border-b border-[hsl(var(--border))] bg-[hsl(var(--primary)/0.06)] px-4 py-2.5 text-left transition-colors hover:bg-[hsl(var(--primary)/0.1)] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
      >
        <Workflow size={15} className="shrink-0 text-[hsl(var(--primary))]" />
        <span className="min-w-0 truncate text-sm font-semibold text-[hsl(var(--foreground))]">
          工作流运行 · {title}
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
          {running ? <Loader2 size={12} className="animate-spin" /> : null}
          {statusSummary}
        </span>
        <ChevronRight
          size={15}
          className={cn(
            "shrink-0 text-[hsl(var(--muted-foreground))] transition-transform",
            !collapsed && "rotate-90",
          )}
        />
      </button>
      {!collapsed && (
        <div className="flex flex-col gap-3 p-3">
          {entries.length > 0 && (
            <ol className="flex flex-col gap-1">
              {entries.map((entry, index) =>
                entry.kind === "step" ? (
                  <li
                    key={`step-${index}`}
                    className="flex items-center gap-2 text-sm text-[hsl(var(--foreground))]"
                  >
                    <span className="shrink-0 rounded bg-[hsl(var(--primary)/0.12)] px-1.5 py-0.5 text-[11px] text-[hsl(var(--primary))]">
                      {STEP_KIND_LABEL[entry.stepKind] ?? "步骤"}
                    </span>
                    <span className="min-w-0 truncate">{entry.desc || entry.stepId}</span>
                  </li>
                ) : (
                  <li
                    key={`log-${index}`}
                    className="whitespace-pre-wrap break-words pl-1 font-mono text-[11px] leading-[1.5] text-[hsl(var(--muted-foreground))]"
                  >
                    {entry.text}
                  </li>
                ),
              )}
            </ol>
          )}
          {stepLoops.length > 0 && (
            <div className="flex flex-col gap-2">
              {stepLoops.map((step) => (
                <AgentLoopBlock
                  key={step.loopName}
                  toolCall={synthToolCall(step.loopName, step.info)}
                  sessionId={sessionId}
                  defaultExpanded
                />
              ))}
            </div>
          )}
          {entries.length === 0 && stepLoops.length === 0 && output ? (
            <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[hsl(var(--border))] px-3 py-2 font-mono text-[11px] leading-[1.5] text-[hsl(var(--muted-foreground))]">
              {output}
            </pre>
          ) : null}
        </div>
      )}
    </div>
  )
}
