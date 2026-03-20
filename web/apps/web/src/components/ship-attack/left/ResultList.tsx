import { useSessionStore } from "@agent/core"
import { ResultListItem } from "./ResultListItem"

export function ResultList() {
  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)

  if (sessions.length === 0) {
    return (
      <div className="flex items-center justify-center py-8 text-sm text-[hsl(var(--muted-foreground))]">
        暂无成果
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-1 px-2">
      {sessions.map((s) => (
        <ResultListItem
          key={s.id}
          session={s}
          isActive={s.id === activeSessionId}
          onClick={() => setActiveSession(s.id)}
        />
      ))}
    </div>
  )
}
