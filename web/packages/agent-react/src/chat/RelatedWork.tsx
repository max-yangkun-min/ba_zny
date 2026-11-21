import {
  completionNotice,
  namedSubagent,
  type CompletionNotice,
  type ToolCallInfo,
} from "@blade-hq/agent-client/internal"
import { Dialog, DialogContent, DialogTitle } from "@blade-hq/ui/composites/dialog"
import { ArrowUpRight, Bot, ClipboardList, Terminal } from "lucide-react"
import { createContext, type ReactNode, useContext, useEffect, useState } from "react"
import { useBladeClient } from "../context"
import { useChatEnvironment } from "./runtime/environment"
import { useCurrentChatSessionId, useSessionState } from "./runtime/session-source"

export type RelatedWork = { sessionId: string; title: string } |
  { sessionId: string; taskId: string; title: string }

export const RelatedWorkContext = createContext<(target: RelatedWork) => void>(() => {})

/** The same log reader is used by the completion link and the input toolbar. */
export function BackgroundLogDialog({
  sessionId,
  taskId,
  title,
  onClose,
}: { sessionId: string; taskId: string; title: string; onClose: () => void }) {
  const client = useBladeClient()
  const [output, setOutput] = useState<string | null>(null)
  useEffect(() => {
    let disposed = false
    setOutput(null)
    void client.sessions.getBackgroundTask(sessionId, taskId, 300).then(
      (detail) => { if (!disposed) setOutput(detail.output || "暂无输出") },
      () => { if (!disposed) setOutput("日志已无法读取，可能已被清理") },
    )
    return () => { disposed = true }
  }, [client, sessionId, taskId])

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent aria-describedby={undefined} className="flex max-h-[82vh] max-w-3xl flex-col gap-0 overflow-hidden p-0">
        <DialogTitle className="border-b border-[hsl(var(--border))] px-4 py-4 pr-14">
          {title || "后台任务日志"}
        </DialogTitle>
        <pre className="min-h-32 overflow-auto whitespace-pre-wrap break-words p-4 text-xs leading-5">
          {output ?? "正在加载日志…"}
        </pre>
      </DialogContent>
    </Dialog>
  )
}

export function CompletionNoticeRow({ notice }: { notice: CompletionNotice }) {
  const environment = useChatEnvironment()
  const open = useContext(RelatedWorkContext)
  const currentSession = useCurrentChatSessionId()
  const { source, title } = notice
  const kind = source.source_kind
  const isCommand = kind === "bg_bash"
  const isBoard = kind === "board"
  const label = isCommand ? "后台任务已结束" : isBoard ? "看板任务已结束" : "子智能体已结束"
  const Icon = isCommand ? Terminal : isBoard ? ClipboardList : Bot
  const boardTarget = isBoard && source.project_id && source.task_id && environment.openBoardTask
  const canOpen = isCommand ? !!(source.task_id && currentSession) : !!(boardTarget || source.source_session_id)
  const display = title.replace(/^((?:子智能体|看板任务) .+?) 已结束（[^\n]*?）(?=\n|$)/, "$1")
    .replace(/^(子智能体 )\/root\//, "$1")
  const action = isCommand ? "查看日志" : boardTarget ? "查看任务" : "查看完整执行过程"
  const handleOpen = () => {
    if (isCommand && source.task_id && currentSession) {
      open({ sessionId: currentSession, taskId: source.task_id, title: display || label })
    } else if (isBoard && source.project_id && source.task_id && environment.openBoardTask) {
      environment.openBoardTask(source.project_id, source.task_id)
    } else if (source.source_session_id) {
      open({ sessionId: source.source_session_id, title: display.split("\n")[0] || label })
    }
  }
  return (
    <div className="flex items-start gap-2 rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm">
      <Icon size={15} className="mt-0.5 shrink-0 text-[hsl(var(--muted-foreground))]" />
      <div className="min-w-0 flex-1">
        <div className="font-medium">{label}</div>
        {display && <div className="mt-1 whitespace-pre-wrap break-words text-xs text-[hsl(var(--muted-foreground))]">{display}</div>}
      </div>
      {canOpen && <WorkLink onClick={handleOpen}>{action}</WorkLink>}
    </div>
  )
}

export function NamedSubagentCard({ tool, sessionId }: { tool: ToolCallInfo; sessionId?: string }) {
  const agent = namedSubagent(tool)
  const open = useContext(RelatedWorkContext)
  const runStatus = useSessionState(sessionId, (state) => {
    if (!agent?.sessionId) return "运行中"
    for (const turn of state.turns) {
      const source = completionNotice(turn.blocks)?.source
      if (source?.source_kind === "subagent" && source.source_session_id === agent.sessionId &&
          (!agent.requestId || source.source_request_id === agent.requestId)) {
        switch (source.status) {
          case "completed": return "已完成"
          case "failed": return "执行失败"
          case "interrupted":
          case "cancelled": return "已中断"
          default: return "已结束"
        }
      }
    }
    return "运行中"
  })
  if (!agent) return null
  const failed = tool.status === "error" || tool.status === "cancelled"
  return (
    <div className="flex items-center gap-2 rounded-lg border border-[hsl(var(--border))] px-3 py-2 text-sm">
      <Bot size={16} className="shrink-0 text-[hsl(var(--muted-foreground))]" />
      <span className="min-w-0 flex-1 truncate font-medium">{agent.name}</span>
      {agent.action === "send" && (
        <span className="shrink-0 text-xs text-[hsl(var(--muted-foreground))]">补充指令</span>
      )}
      <span className="shrink-0 text-xs text-[hsl(var(--muted-foreground))]">
        {failed ? (agent.action === "send" ? "发送失败" : "未能启动") : runStatus}
      </span>
      {agent.sessionId && (
        <WorkLink onClick={() => { if (agent.sessionId) open({ sessionId: agent.sessionId, title: agent.name }) }}>
          查看
        </WorkLink>
      )}
    </div>
  )
}

function WorkLink({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-1 text-xs font-medium text-[hsl(var(--primary))] hover:bg-[hsl(var(--accent))] focus-visible:outline focus-visible:outline-[hsl(var(--ring))]"
    >
      {children}<ArrowUpRight size={12} aria-hidden="true" />
    </button>
  )
}
