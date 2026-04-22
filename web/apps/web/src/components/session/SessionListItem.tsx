import { cn } from "@/lib/utils"
import type { SessionInfo } from "@agent/core"
import { Loader2 } from "lucide-react"
import { StatusBadge } from "../common/StatusBadge"
import { getSessionLabel } from "./session-utils"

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
        "flex w-full flex-col gap-1 rounded-md border-l-2 px-3 py-2 text-left text-sm transition-all hover:bg-[hsl(var(--accent))]",
        active ? "border-l-[hsl(var(--primary))] bg-[hsl(var(--accent))]" : "border-l-transparent",
      )}
    >
      <div className="flex items-center gap-2">
        {session.status === "running" && (
          <Loader2 size={11} className="shrink-0 animate-spin text-blue-400" />
        )}
        <span className="truncate text-[13px] font-medium leading-snug">
          {getSessionLabel(session)}
        </span>
      </div>
      <div className="flex items-center gap-2">
        <StatusBadge status={session.status} />
        <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
          {session.id.slice(0, 8)}
        </span>
      </div>
    </button>
  )
}
