import { Check, ChevronRight, Loader2, X } from "lucide-react"
import { useState } from "react"
import { cn } from "../../lib/utils"
import type { ToolCallInfo } from "../../schemas/message"
import { AskUserQuestionBlock, parseAskUserQuestion } from "./AskUserQuestionBlock"

const TOOL_NAME_MAP: Record<string, string> = {
  Bash: "执行命令",
  Read: "读取文件",
  Write: "写入文件",
  Edit: "编辑文件",
  Agent: "调用技能",
  AskUserQuestion: "提问用户",
  TaskCreate: "创建任务",
  TaskUpdate: "更新任务",
  TaskList: "任务列表",
  TaskOutput: "任务输出",
  TaskStop: "停止任务",
  plan: "生成计划",
  sync_plan_task: "同步任务",
}

function displayToolName(name: string): string {
  return TOOL_NAME_MAP[name] ?? name
}

interface Props {
  toolCall: ToolCallInfo
  onAnswer?: (answer: string) => void
  answered?: boolean
}

export function ToolCallBlock({ toolCall, onAnswer, answered }: Props) {
  const [expanded, setExpanded] = useState(toolCall.status === "error")

  // Special rendering for AskUserQuestion
  if (toolCall.name === "AskUserQuestion" && toolCall.result) {
    const askData = parseAskUserQuestion(toolCall.result)
    if (askData && onAnswer) {
      return <AskUserQuestionBlock data={askData} answered={!!answered} onAnswer={onAnswer} />
    }
  }

  const statusBadge =
    toolCall.status === "pending" ? (
      <span className="flex items-center gap-1 rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
        <Loader2 size={10} className="animate-spin" />
        <span>Running</span>
      </span>
    ) : toolCall.status === "error" ? (
      <span className="flex items-center gap-1 rounded-full bg-red-500/10 px-2 py-0.5 text-[10px] text-red-400">
        <X size={10} />
        <span>Error</span>
      </span>
    ) : (
      <span className="flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-400">
        <Check size={10} />
        <span>Done</span>
      </span>
    )

  return (
    <div className="ml-4 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-xs">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-1.5 rounded-t-2xl px-3 py-2 text-left font-mono transition-colors hover:bg-[hsl(var(--accent))] focus:outline-none"
      >
        <ChevronRight
          size={11}
          className={cn(
            "text-[hsl(var(--muted-foreground))] transition-transform",
            expanded && "rotate-90",
          )}
        />
        {statusBadge}
        <span className="font-medium text-[hsl(var(--primary))]">
          {displayToolName(toolCall.name)}
        </span>
      </button>
      {expanded && (
        <div className="border-t border-[hsl(var(--border))] px-3 py-2">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            Arguments
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-2 font-mono text-[11px] text-[hsl(var(--foreground))]">
            {formatArgs(toolCall.arguments)}
          </pre>
          {toolCall.result != null && (
            <>
              <div className="mb-1 mt-3 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                Result
              </div>
              <pre
                className={cn(
                  "overflow-x-auto whitespace-pre-wrap rounded-md p-2 font-mono text-[11px]",
                  toolCall.status === "error"
                    ? "bg-red-500/5 text-red-300"
                    : "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]",
                )}
              >
                {toolCall.result}
              </pre>
            </>
          )}
        </div>
      )}
      {!expanded && toolCall.result != null && (
        <div className="border-t border-[hsl(var(--border))] px-3 py-1.5 text-[hsl(var(--muted-foreground))] truncate">
          {toolCall.result}
        </div>
      )}
    </div>
  )
}

function formatArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}
