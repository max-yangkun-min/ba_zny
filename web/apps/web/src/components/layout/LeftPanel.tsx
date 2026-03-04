import { useAuthStore, useSession } from "@agent/core"
import { useEffect } from "react"
import { SessionDetail } from "../session/SessionDetail"
import { SessionList } from "../session/SessionList"

export function LeftPanel() {
  const { sessions, activeSession, fetchSessions } = useSession()
  const logout = useAuthStore((s) => s.logout)

  useEffect(() => {
    fetchSessions()
  }, [fetchSessions])

  return (
    <div className="flex h-full flex-col border-r">
      <div className="flex items-center justify-between border-b px-3 py-2">
        <span className="text-sm font-semibold">Sessions</span>
        <button
          type="button"
          onClick={logout}
          className="text-xs text-[hsl(var(--muted-foreground))] hover:underline"
        >
          Logout
        </button>
      </div>
      <div className="flex-1 overflow-y-auto">
        <SessionList sessions={sessions} />
      </div>
      {activeSession && (
        <div className="border-t">
          <SessionDetail session={activeSession} />
        </div>
      )}
    </div>
  )
}
