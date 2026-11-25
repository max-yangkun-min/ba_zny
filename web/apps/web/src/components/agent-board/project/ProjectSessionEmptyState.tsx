import { useAgentAppearance } from "@/agent/api/public-config"
import { chatErrorForDisplay } from "@blade-hq/agent-client"
import { useConnectionStore, useSessionDetail, useSessionState } from "@/agent"
import { Loader2, MessageSquare, RefreshCw } from "lucide-react"
import { useEffect, useState } from "react"

export function ProjectSessionEmptyState({ sessionId }: { sessionId: string }) {
  const { softwareFactoryTitle } = useAgentAppearance()
  const connectionStatus = useConnectionStore((state) => state.status)
  const isStreaming = useSessionState(sessionId, (state) => state.isStreaming)
  const liveStatus = useSessionState(sessionId, (state) => state.status)
  const sessionDetail = useSessionDetail(sessionId)
  const sessionStatus = liveStatus ?? sessionDetail?.status
  const errorMessage = useSessionState(sessionId, (state) => state.errorMessage)
  const [elapsedMs, setElapsedMs] = useState(0)
  const startedAt = Number(localStorage.getItem(`factory-session-initializing:${sessionId}`) || 0)

  useEffect(() => {
    if (
      sessionStatus === "completed" ||
      sessionStatus === "failed" ||
      sessionStatus === "interrupted" ||
      sessionStatus === "waiting_for_input"
    ) {
      localStorage.removeItem(`factory-session-initializing:${sessionId}`)
    }
  }, [sessionId, sessionStatus])

  useEffect(() => {
    if (!startedAt) return
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAt))
    update()
    const timer = window.setInterval(update, 1000)
    return () => window.clearInterval(timer)
  }, [startedAt])

  if (!startedAt) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 py-24 text-muted-foreground">
        <MessageSquare size={40} strokeWidth={1.5} />
        <span className="text-base font-medium">开始项目对话</span>
        <span className="text-sm opacity-60">在下方输入需求，智能体会继续推进项目</span>
      </div>
    )
  }

  const waitingLong = elapsedMs >= 15_000
  const stage = errorMessage
    ? { title: "初始化未完成", detail: chatErrorForDisplay(errorMessage) }
    : connectionStatus !== "connected"
      ? { title: "正在连接智能体", detail: "正在建立实时连接，请稍候…" }
      : isStreaming
        ? { title: "正在等待模型响应", detail: "智能体已经收到需求，正在准备首个回复…" }
        : { title: "正在创建项目会话", detail: "正在准备工作空间和项目上下文…" }

  return (
    <div className="mx-auto flex max-w-md flex-col items-center px-6 py-20 text-center">
      <div className="grid h-12 w-12 place-items-center rounded-[12px] bg-muted text-foreground">
        {errorMessage ? <RefreshCw size={20} /> : <Loader2 size={20} className="animate-spin" />}
      </div>
      <h2 className="mt-4 text-base font-semibold text-foreground">{stage.title}</h2>
      <p className="mt-2 text-sm leading-6 text-muted-foreground">{stage.detail}</p>
      {waitingLong && !errorMessage ? (
        <p className="mt-3 rounded-full bg-[hsl(var(--swf-warning-soft))] px-3 py-1 text-xs text-[hsl(var(--swf-warning))]">
          仍在处理中，复杂项目可能需要更长时间
        </p>
      ) : null}
      {(waitingLong || errorMessage) ? (
        <div className="mt-5 flex items-center gap-2">
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="rounded-[8px] border border-border px-3 py-2 text-xs font-semibold hover:bg-muted"
          >
            重试连接
          </button>
          <button
            type="button"
            onClick={() => window.location.assign("/projects")}
            className="rounded-[8px] px-3 py-2 text-xs font-semibold text-muted-foreground hover:bg-muted"
          >
            返回{softwareFactoryTitle}
          </button>
        </div>
      ) : null}
    </div>
  )
}
