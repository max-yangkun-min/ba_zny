import type { SessionInfo } from "@bladeai/agent-kit"
import { useSession } from "@bladeai/agent-kit"
import { Plus } from "lucide-react"
import { useState } from "react"
import { useLocation } from "wouter"
import { SessionListItem } from "./SessionListItem"
import { shouldShowSessionInHistory } from "./session-utils"

export function SessionList({ sessions }: { sessions: SessionInfo[] }) {
  const { createSession, activeSessionId } = useSession()
  const [error, setError] = useState<string | null>(null)
  const [, navigate] = useLocation()

  const handleCreateSession = async () => {
    setError(null)
    try {
      const sessionId = await createSession()
      navigate(`/chat/${sessionId}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(`创建对话失败: ${message}`)
      // Auto-hide error after 5 seconds
      setTimeout(() => setError(null), 5000)
    }
  }

  return (
    <div className="flex flex-col pt-1">
      <button
        type="button"
        onClick={handleCreateSession}
        className="mx-2 mt-1.5 flex items-center gap-2 rounded-md border border-dashed border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-all hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))]"
      >
        <Plus size={13} />
        新建会话
      </button>
      {error && (
        <p className="mx-2 mt-2 rounded-lg bg-[hsl(var(--destructive)/0.1)] px-3 py-2 text-sm text-[hsl(var(--destructive))]">
          {error}
        </p>
      )}
      <div className="mt-2 flex flex-col gap-0.5 px-1.5">
        {sessions.filter(shouldShowSessionInHistory).map((session) => (
          <SessionListItem
            key={session.id}
            session={session}
            active={session.id === activeSessionId}
            onClick={() => navigate(`/chat/${session.id}`)}
          />
        ))}
      </div>
    </div>
  )
}
