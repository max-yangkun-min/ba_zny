import { useSession } from "@blade-hq/agent-kit/react"
import { useState } from "react"

export function SessionSidebar() {
  const { sessions, activeSessionId, loading, createSession, setActiveSession, deleteSession } =
    useSession()
  const [creating, setCreating] = useState(false)

  const handleCreate = async () => {
    setCreating(true)
    try {
      const sessionId = await createSession("AgentKit example session")
      setActiveSession(sessionId)
    } finally {
      setCreating(false)
    }
  }

  return (
    <aside className="flex min-h-0 flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <span className="text-[10px] font-medium tracking-widest text-[hsl(var(--muted-foreground))] uppercase">
          Sessions
        </span>
        <button
          type="button"
          className="ml-auto rounded border px-2 py-1 text-xs disabled:opacity-50"
          disabled={creating}
          onClick={() => void handleCreate()}
        >
          New
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {loading ? <p className="p-2 text-xs text-[hsl(var(--muted-foreground))]">Loading...</p> : null}
        {sessions.map((session) => (
          <div
            key={session.id}
            className={`mb-1 flex items-center gap-2 rounded border px-2 py-2 text-left text-xs ${
              session.id === activeSessionId
                ? "border-[hsl(var(--primary))] bg-[hsl(var(--secondary))]"
                : "border-transparent hover:border-[hsl(var(--border))]"
            }`}
          >
            <button
              type="button"
              className="min-w-0 flex-1 text-left"
              onClick={() => setActiveSession(session.id)}
            >
              <span className="block truncate font-medium">{session.intent || "Untitled"}</span>
              <span className="block truncate text-[10px] text-[hsl(var(--muted-foreground))]">
                {session.status}
              </span>
            </button>
            <button
              type="button"
              className="rounded px-1 text-[10px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--destructive))]"
              onClick={() => void deleteSession(session.id)}
            >
              Delete
            </button>
          </div>
        ))}
      </div>
    </aside>
  )
}
