import { Check, ChevronRight, Loader2, X } from "lucide-react"
import { useState } from "react"
import { apiFetchText, getBaseUrl } from "../../api/client"
import { cn } from "../../lib/utils"
import type { ToolCallInfo } from "../../schemas/message"
import { useSessionStore } from "../../stores/session-store"
import { useUiStore } from "../../stores/ui-store"
import { AgentLoopBlock } from "./AgentLoopBlock"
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
  BgTaskOutput: "任务输出",
  BgTaskStop: "停止任务",
  plan: "生成计划",
  sync_plan_task: "同步任务",
}

/** Tools that have a file_path in their arguments */
const FILE_TOOLS = new Set(["Read", "Write", "Edit"])

function displayToolName(name: string, argsStr?: string): string {
  if (name === "Agent" && argsStr) {
    try {
      const args = JSON.parse(argsStr)
      if (args.skill_id) return `选择了 ${args.skill_id} 技能`
    } catch {}
  }
  return TOOL_NAME_MAP[name] ?? name
}

function extractFilePath(toolName: string, argsStr: string): string | null {
  if (!FILE_TOOLS.has(toolName)) return null
  try {
    const args = JSON.parse(argsStr)
    return args.file_path ?? null
  } catch {
    return null
  }
}

function FilePathLink({ filePath }: { filePath: string }) {
  const sessionId = useSessionStore((s) => s.activeSessionId)
  const pushArtifact = useUiStore((s) => s.pushArtifact)

  const fileName = filePath.split("/").pop() ?? filePath

  const handleClick = async () => {
    if (!sessionId) return
    const ext = fileName.split(".").pop()?.toLowerCase() ?? ""
    const imgExts = ["png", "jpg", "jpeg", "gif", "svg", "webp", "ico", "bmp"]
    const fileUrl = `${getBaseUrl()}/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`

    // Image: open directly with API URL
    if (imgExts.includes(ext)) {
      pushArtifact({ type: "image", content: fileUrl, title: fileName, key: filePath })
      return
    }
    // PDF: open in iframe with API URL
    if (ext === "pdf") {
      pushArtifact({ type: "pdf", content: fileUrl, title: fileName, key: filePath })
      return
    }
    // Text files: fetch content
    try {
      const content = await apiFetchText(
        `/api/sessions/${sessionId}/files/${encodeURIComponent(filePath)}`,
      )
      const mdExts = ["md", "markdown"]
      const htmlExts = ["html", "htm"]

      let type: "file" | "markdown" | "html" = "file"
      if (mdExts.includes(ext)) type = "markdown"
      else if (htmlExts.includes(ext)) type = "html"

      pushArtifact({ type, content, title: fileName, key: filePath })
    } catch {
      // Silently fail -- file may not exist in sandbox
    }
  }

  return (
    <button
      type="button"
      onClick={handleClick}
      className="inline-flex items-center gap-1 text-blue-400 hover:text-blue-300 hover:underline cursor-pointer font-mono"
      title={`预览 ${filePath}`}
    >
      {fileName}
    </button>
  )
}

interface Props {
  toolCall: ToolCallInfo
  onAnswer?: (answer: string) => void
  answered?: boolean
  sessionId?: string
}

export function ToolCallBlock({ toolCall, onAnswer, answered, sessionId }: Props) {
  const [expanded, setExpanded] = useState(toolCall.status === "error")
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const resolvedSessionId = sessionId ?? activeSessionId ?? ""

  // Agent tool calls render as AgentLoopBlock
  if (toolCall.name === "Agent" && resolvedSessionId) {
    return <AgentLoopBlock toolCall={toolCall} sessionId={resolvedSessionId} />
  }

  // Special rendering for AskUserQuestion
  if (toolCall.name === "AskUserQuestion" && toolCall.result) {
    const askData = parseAskUserQuestion(toolCall.result)
    if (askData && onAnswer) {
      return <AskUserQuestionBlock data={askData} answered={!!answered} onAnswer={onAnswer} />
    }
  }

  const filePath = extractFilePath(toolCall.name, toolCall.arguments)

  const statusBadge =
    toolCall.status === "pending" ? (
      <span className="flex items-center gap-1 rounded-full bg-[hsl(var(--muted))] px-2 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
        <Loader2 size={10} className="animate-spin" />
        <span>运行中</span>
      </span>
    ) : toolCall.status === "cancelled" ? (
      <span className="flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] text-amber-300">
        <X size={10} />
        <span>已取消</span>
      </span>
    ) : toolCall.status === "error" ? (
      <span className="flex items-center gap-1 rounded-full bg-[hsl(var(--destructive)/0.1)] px-2 py-0.5 text-[10px] text-[hsl(var(--destructive))]">
        <X size={10} />
        <span>错误</span>
      </span>
    ) : (
      <span className="flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-400">
        <Check size={10} />
        <span>完成</span>
      </span>
    )

  return (
    <div className="ml-4 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-xs">
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-1.5 rounded-t-2xl px-3 py-2 text-left font-mono transition-colors hover:bg-[hsl(var(--accent))] focus-visible:ring-1 focus-visible:ring-[hsl(var(--ring))] focus:outline-none"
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
          {displayToolName(toolCall.name, toolCall.arguments)}
        </span>
        {filePath && (
          <span className="ml-1 text-[hsl(var(--muted-foreground))]">
            <FilePathLink filePath={filePath} />
          </span>
        )}
      </button>
      {expanded && (
        <div className="border-t border-[hsl(var(--border))] px-3 py-2">
          <div className="mb-1 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
            参数
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap rounded-md bg-[hsl(var(--muted))] p-2 font-mono text-[11px] text-[hsl(var(--foreground))]">
            {formatArgs(toolCall.arguments)}
          </pre>
          {toolCall.result != null && (
            <>
              <div className="mb-1 mt-3 text-[10px] uppercase tracking-wider text-[hsl(var(--muted-foreground))]">
                结果
              </div>
              <pre
                className={cn(
                  "overflow-x-auto whitespace-pre-wrap rounded-md p-2 font-mono text-[11px]",
                  toolCall.status === "error"
                    ? "bg-[hsl(var(--destructive)/0.05)] text-[hsl(var(--destructive))]"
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
