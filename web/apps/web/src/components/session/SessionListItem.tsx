import { cn } from "@/lib/utils"
import type { SessionInfo } from "@agent/core"
import { Loader2 } from "lucide-react"
import { StatusBadge } from "../common/StatusBadge"

interface Props {
  session: SessionInfo
  active: boolean
  onClick: () => void
}

export function SessionListItem({ session, active, onClick }: Props) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex w-full flex-col gap-1 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]",
        active && "bg-[hsl(var(--accent))]",
      )}
    >
      <div className="flex items-center gap-2">
        {session.status === "running" && (
          <Loader2 size={12} className="animate-spin text-blue-500" />
        )}
        <span className="truncate font-medium">{session.intent || "New Session"}</span>
      </div>
      <div className="flex items-center gap-2">
        <StatusBadge status={session.status} />
        <span className="text-xs text-[hsl(var(--muted-foreground))]">
          {session.id.slice(0, 8)}
        </span>
      </div>
    </button>
  )
}
