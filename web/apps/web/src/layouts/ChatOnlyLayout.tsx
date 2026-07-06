import type { SessionInfo } from "@blade-hq/agent-kit/react"
import { useSessionStore } from "@blade-hq/agent-kit/react"
import { useEffect } from "react"
import { CenterPanel } from "../components/layout/CenterPanel"
import { GlobalHeader } from "../components/layout/GlobalHeader"

type ChatOnlyLayoutProps = {
  session: SessionInfo
  sessionId: string
}

export function ChatOnlyLayout({ session, sessionId }: ChatOnlyLayoutProps) {
  const activeSessionId = useSessionStore((state) => state.activeSessionId)
  const fetchAllSessions = useSessionStore((state) => state.fetchAllSessions)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const upsertSession = useSessionStore((state) => state.upsertSession)

  useEffect(() => {
    upsertSession(session)
    if (activeSessionId !== sessionId) {
      setActiveSession(sessionId)
    }
  }, [activeSessionId, session, sessionId, setActiveSession, upsertSession])

  useEffect(() => {
    void fetchAllSessions().catch(() => {})
  }, [fetchAllSessions])

  if (activeSessionId !== sessionId) {
    return (
      <div className="flex min-h-screen items-center justify-center text-sm text-[hsl(var(--muted-foreground))]">
        <p>加载会话中...</p>
      </div>
    )
  }

  return (
    <div className="flex h-screen flex-col bg-[hsl(var(--background))]">
      <GlobalHeader />
      <main className="min-h-0 flex-1">
        <CenterPanel />
      </main>
    </div>
  )
}
