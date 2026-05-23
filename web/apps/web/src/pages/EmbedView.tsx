import { useSessionStore } from "@blade-hq/agent-kit/react"
import { ChatView } from "@blade-hq/agent-kit/chat"
import { useEffect, useState } from "react"
import { useResyncSessionSkills } from "../components/session/useResyncSessionSkills"

/**
 * Minimal embed view: chat-only, no session management UI.
 * Usage: /?mode=embed&session_id=xxx&token=yyy
 */
export function EmbedView({ sessionId: initialSessionId }: { sessionId: string | null }) {
  const [sessionId, setSessionId] = useState(initialSessionId)
  const { isResyncing, resync } = useResyncSessionSkills(sessionId)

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
      <ChatView
        sessionId={sessionId}
        onResyncSkills={() => void resync()}
        isResyncingSkills={isResyncing}
        onCommand={(commandId) => {
          if (commandId === "resync") {
            void resync()
          }
        }}
      />
    </div>
  )
}

function CreateSessionView({ onCreated }: { onCreated: (id: string) => void }) {
  const createSession = useSessionStore((s) => s.createSession)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleCreate = async () => {
    setLoading(true)
    setError(null)
    try {
      const id = await createSession()
      onCreated(id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(error)
      setError(`创建对话失败。${message}`)
      setLoading(false)
    }
  }

  return (
    <div className="flex h-screen items-center justify-center">
      <div className="flex flex-col items-center gap-4">
        <button
          type="button"
          onClick={handleCreate}
          disabled={loading}
          className="rounded-md bg-[hsl(var(--primary))] px-4 py-2 text-sm text-[hsl(var(--primary-foreground))] disabled:opacity-50"
        >
          {loading ? "创建中..." : "开始会话"}
        </button>
        {error && (
          <p className="max-w-md rounded-lg bg-[hsl(var(--destructive)/0.1)] px-3 py-2 text-sm text-[hsl(var(--destructive))]">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
