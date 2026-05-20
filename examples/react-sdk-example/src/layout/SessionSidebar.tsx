import { useSession, useSessionStore } from "@bladeai/agent-kit"
import { SessionList } from "@bladeai/agent-kit/session"

export function SessionSidebar() {
  const sessions = useSessionStore((s) => s.sessions)
  const { setActiveSession } = useSession()

  return (
    <aside className="flex flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="border-b px-3 py-2 text-[10px] font-medium tracking-widest text-[hsl(var(--muted-foreground))] uppercase">
        会话
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <SessionList
          sessions={sessions}
          onSessionSelect={(id) => void setActiveSession(id)}
          onSessionCreated={(id) => void setActiveSession(id)}
        />
      </div>
    </aside>
  )
}
