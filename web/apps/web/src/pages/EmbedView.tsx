import { useSessionStore } from "@agent/core"
import { ChatView } from "@agent/core/chat"
import { useEffect, useState } from "react"

/**
 * Minimal embed view: chat-only, no session management UI.
 * Usage: /?mode=embed&session_id=xxx&token=yyy
 */
export function EmbedView({ sessionId: initialSessionId }: { sessionId: string | null }) {
  const [sessionId, setSessionId] = useState(initialSessionId)

  useEffect(() => {
    if (sessionId) {
      useSessionStore.getState().setActiveSession(sessionId)
    }
  }, [sessionId])

  if (!sessionId) {
    return <CreateSessionView onCreated={setSessionId} />
  }

  return (
    <div className="flex h-screen flex-col">
      <ChatView sessionId={sessionId} />
    </div>
  )
}

function CreateSessionView({ onCreated }: { onCreated: (id: string) => void }) {
  const createSession = useSessionStore((s) => s.createSession)
  const [loading, setLoading] = useState(false)

  const handleCreate = async () => {
    setLoading(true)
    const id = await createSession()
    onCreated(id)
  }

  return (
    <div className="flex h-screen items-center justify-center">
      <button
        type="button"
        onClick={handleCreate}
        disabled={loading}
        className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
      >
        {loading ? "Creating..." : "Start Session"}
      </button>
    </div>
  )
}
