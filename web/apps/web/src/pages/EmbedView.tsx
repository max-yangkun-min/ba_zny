import { registerCreatedSession, sessionsApi, useSessionStore, useUiBridgeStore } from "@/agent"
import { ChatView } from "@/agent/chat-host/ChatView"
import { Button } from "@blade-hq/ui/composites/button"
import { useEffect, useRef, useState } from "react"

async function createAndActivateSession(intent?: string): Promise<string> {
  const { session_id: sessionId } = await sessionsApi.createSession(intent)
  const now = new Date().toISOString()
  registerCreatedSession({
    id: sessionId,
    intent: intent ?? "",
    status: "created",
    created_at: now,
    updated_at: now,
  })
  useSessionStore.getState().setActiveSession(sessionId)
  return sessionId
}

export function EmbedView({ sessionId: initialSessionId }: { sessionId: string | null }) {
  const [sessionId, setSessionId] = useState(initialSessionId)
  const intent = new URLSearchParams(window.location.search).get("intent")?.trim() || null
  const autostartedRef = useRef(false)
  const [autostarting, setAutostarting] = useState(!!intent && !initialSessionId)

  useEffect(() => {
    if (sessionId) {
      useSessionStore.getState().setActiveSession(sessionId)
    }
  }, [sessionId])

  useEffect(() => {
    if (autostartedRef.current || sessionId || !intent) return
    autostartedRef.current = true
    void createAndActivateSession(intent)
      .then((id) => {
        useUiBridgeStore.getState().addDraftAppend(id, intent)
        setSessionId(id)
      })
      .catch(() => {
        autostartedRef.current = false
        setAutostarting(false)
      })
  }, [sessionId, intent])

  if (!sessionId) {
    if (autostarting) {
      return (
        <div className="flex h-screen items-center justify-center text-sm text-muted-foreground">
          正在打开会话…
        </div>
      )
    }
    return <CreateSessionView onCreated={setSessionId} intent={intent} />
  }

  return (
    <div className="flex h-screen flex-col">
      <ChatView
        sessionId={sessionId}
      />
    </div>
  )
}

function CreateSessionView({
  onCreated,
  intent,
}: {
  onCreated: (id: string) => void
  intent?: string | null
}) {
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleCreate = async () => {
    setLoading(true)
    setError(null)
    try {
      const id = await createAndActivateSession(intent ?? undefined)
      if (intent) useUiBridgeStore.getState().addDraftAppend(id, intent)
      onCreated(id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      setError(`创建对话失败。${message}`)
      setLoading(false)
    }
  }

  return (
    <div className="flex h-screen items-center justify-center">
      <div className="flex flex-col items-center gap-4">
        <Button
          type="button"
          onClick={handleCreate}
          disabled={loading}
          className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          {loading ? "创建中..." : "开始会话"}
        </Button>
        {error && (
          <p className="max-w-md rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </div>
    </div>
  )
}
