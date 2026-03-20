import { useSessionStore } from "@agent/core"
import { MessageSquare } from "lucide-react"
import { ResultListItem } from "./ResultListItem"

export function ResultList() {
  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)

  if (sessions.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-8 text-muted-foreground">
        <MessageSquare className="w-8 h-8 mb-2 opacity-50" />
        <p className="text-sm">暂无对话记录</p>
        <p className="text-xs mt-1">开始新对话后将在此显示</p>
      </div>
    )
  }

  return (
    <>
      {sessions.map((s) => (
        <ResultListItem
          key={s.id}
          session={s}
          isActive={s.id === activeSessionId}
          onClick={() => setActiveSession(s.id)}
        />
      ))}
    </>
  )
}
