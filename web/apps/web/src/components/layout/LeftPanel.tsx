import { useAuthStore, useSession } from "@agent/core"
import { Zap } from "lucide-react"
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
    <div className="flex h-full flex-col bg-[hsl(var(--card))]">
      <div className="flex items-center justify-between border-b px-3 py-3">
        <div className="flex items-center gap-2">
          <div className="flex h-6 w-6 items-center justify-center rounded-md bg-[hsl(var(--primary))]">
            <Zap size={13} className="text-[hsl(var(--primary-foreground))]" fill="currentColor" />
          </div>
          <span className="text-sm font-semibold tracking-tight text-[hsl(var(--foreground))]">
            Blade
          </span>
        </div>
        <button
          type="button"
          onClick={logout}
          className="text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:text-[hsl(var(--foreground))]"
        >
          Logout
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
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
