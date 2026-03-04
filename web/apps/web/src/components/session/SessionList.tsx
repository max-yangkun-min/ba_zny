import type { SessionInfo } from "@agent/core"
import { useSession } from "@agent/core"
import { Plus } from "lucide-react"
import { SessionListItem } from "./SessionListItem"

export function SessionList({ sessions }: { sessions: SessionInfo[] }) {
  const { createSession, activeSessionId, setActiveSession } = useSession()

  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={() => createSession()}
        className="mx-2 mt-2 flex items-center gap-1.5 rounded-md border border-dashed px-3 py-1.5 text-sm text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
      >
        <Plus size={14} />
        New Session
      </button>
      <div className="mt-2 flex flex-col gap-0.5 px-1">
        {sessions.map((session) => (
          <SessionListItem
            key={session.id}
            session={session}
            active={session.id === activeSessionId}
            onClick={() => setActiveSession(session.id)}
          />
        ))}
      </div>
    </div>
  )
}
