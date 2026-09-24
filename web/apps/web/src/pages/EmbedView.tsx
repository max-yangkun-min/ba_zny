import { registerCreatedSession, sessionsApi, useSessionStore, useUiBridgeStore } from "@/agent"
import { ChatView } from "@/agent/components/chat"
import { useEffect, useRef, useState } from "react"
import { useResyncSessionSkills } from "../components/session/useResyncSessionSkills"

/**
 * Minimal embed view: chat-only, no session management UI.
 * Usage: /?mode=embed&session_id=xxx&token=yyy
 *   &intent=xxx — 嵌入方（如 BH 资源详情）预置开场白：自动建会话 + 预填输入框，
 *   用户点发送即可，无需先点「开始会话」。
 */
/** 建一个空会话、登记进会话缓存并切过去（旧 session-store.createSession 的流程）。 */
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
  const { isResyncing, resync } = useResyncSessionSkills(sessionId)
  const intent = new URLSearchParams(window.location.search).get("intent")?.trim() || null
  const autostartedRef = useRef(false)
  // autostart 进行中：隐藏手动「开始会话」按钮，否则用户在 createSession 返回前点它
  // 会并发建出第二个脏会话（autostartedRef 只挡 effect 双跑，挡不住手动点击）。
  const [autostarting, setAutostarting] = useState(!!intent && !initialSessionId)

  useEffect(() => {
    if (sessionId) {
      useSessionStore.getState().setActiveSession(sessionId)
    }
  }, [sessionId])

  // 带 intent 且无现成 session 时：自动建会话并把 intent 预填进输入框（只跑一次）。
  useEffect(() => {
    if (autostartedRef.current || sessionId || !intent) return
    autostartedRef.current = true
    void createAndActivateSession(intent)
      .then((id) => {
        useUiBridgeStore.getState().addDraftAppend(id, intent)
        setSessionId(id)
      })
      .catch(() => {
        // 建会话失败就回退到手动「开始会话」视图（intent 仍预填）。
        autostartedRef.current = false
        setAutostarting(false)
      })
  }, [sessionId, intent])

  if (!sessionId) {
    if (autostarting) {
      return (
        <div className="flex h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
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
