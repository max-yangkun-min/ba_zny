import type { SessionInfo } from "@bladeai/agent-kit"
import { SessionList as SessionListCore } from "@bladeai/agent-kit/session"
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
