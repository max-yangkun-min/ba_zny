import { useSessionStore } from "../stores/session-store"

export function useSession() {
  const sessions = useSessionStore((s) => s.sessions)
  const activeSessionId = useSessionStore((s) => s.activeSessionId)
  const loading = useSessionStore((s) => s.loading)
  const fetchAllSessions = useSessionStore((s) => s.fetchAllSessions)
  const createSession = useSessionStore((s) => s.createSession)
  const setActiveSession = useSessionStore((s) => s.setActiveSession)
  const deleteSession = useSessionStore((s) => s.deleteSession)

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null

  return {
    sessions,
    activeSessionId,
    activeSession,
    loading,
    fetchAllSessions,
    createSession,
    setActiveSession,
    deleteSession,
  }
}
