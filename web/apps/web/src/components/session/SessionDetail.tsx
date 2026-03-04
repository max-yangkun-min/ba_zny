import type { SessionInfo } from "@agent/core"
import { StatusBadge } from "../common/StatusBadge"

export function SessionDetail({ session }: { session: SessionInfo }) {
  return (
    <div className="p-3 text-sm">
      <div className="mb-2 flex items-center gap-2">
        <StatusBadge status={session.status} />
        <span className="text-xs text-[hsl(var(--muted-foreground))]">
          {session.id.slice(0, 8)}
        </span>
      </div>
      {session.intent && (
        <p className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">{session.intent}</p>
      )}
      {session.plan_summary && (
        <p className="text-xs text-[hsl(var(--muted-foreground))]">{session.plan_summary}</p>
      )}
    </div>
  )
}
