import type { SessionInfo } from "@/agent"
import { SessionList as SessionListCore } from "@/agent/components/session"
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
