import type { SessionInfo } from "@agent/core"
import { useSession } from "@agent/core"
import { Plus } from "lucide-react"
import { SessionListItem } from "./SessionListItem"

export function SessionList({ sessions }: { sessions: SessionInfo[] }) {
  const { createSession, activeSessionId, setActiveSession } = useSession()

  return (
    <div className="flex flex-col pt-1">
      <button
        type="button"
        onClick={() => createSession()}
        className="mx-2 mt-1.5 flex items-center gap-2 rounded-md border border-dashed border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-all hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))]"
      >
        <Plus size={13} />
        New Session
      </button>
      <div className="mt-2 flex flex-col gap-0.5 px-1.5">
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
