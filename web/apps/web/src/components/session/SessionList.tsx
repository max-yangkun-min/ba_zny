import type { SessionInfo } from "@blade-hq/agent-kit/react"
import { SessionList as SessionListCore } from "@blade-hq/agent-kit/session"
import { useLocation } from "wouter"

export function SessionList({ sessions }: { sessions: SessionInfo[] }) {
  const [, navigate] = useLocation()

  return (
    <SessionListCore
      sessions={sessions}
      onSessionSelect={(sessionId) => navigate(`/chat/${sessionId}`)}
      onSessionCreated={(sessionId) => navigate(`/chat/${sessionId}`)}
    />
  )
}
