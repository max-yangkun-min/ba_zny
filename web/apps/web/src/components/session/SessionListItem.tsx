import { cn } from "@/lib/utils"
import type { SessionInfo } from "@bladeai/agent-kit"
import { Loader2 } from "lucide-react"
import { StatusBadge } from "../common/StatusBadge"
import { getDisplaySessionStatus, getSessionLabel, isReplaySession } from "./session-utils"

interface Props {
  session: SessionInfo
  active: boolean
  onClick: () => void
}

export function SessionListItem({ session, active, onClick }: Props) {
  const isReplay = isReplaySession(session)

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
        {isReplay ? (
          <span
            className="h-[5px] w-[5px] shrink-0 rounded-full bg-amber-400"
            title="当前属于回放模式"
            aria-label="当前属于回放模式"
          />
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        <StatusBadge status={getDisplaySessionStatus(session)} />
        <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
          {session.id.slice(0, 8)}
        </span>
      </div>
    </button>
  )
}
