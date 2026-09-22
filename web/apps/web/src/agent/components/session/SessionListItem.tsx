import { SessionBranchesButton } from "./SessionBranchesButton"
import { Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import type { SessionInfo } from "../../schemas/session"
import { StatusBadge } from "./StatusBadge"
import { getDisplaySessionStatus, getSessionLabel, isReplaySession } from "./session-utils"

interface Props {
  session: SessionInfo
  active: boolean
  onClick: () => void
}

export function SessionListItem({ session, active, onClick }: Props) {
  const isReplay = isReplaySession(session)

  return (
    <div className="hover-row rounded-md hover:bg-accent focus-within:bg-accent [--hover-row-surface:hsl(var(--accent))]">
      <button
        type="button"
        onClick={onClick}
        className={cn(
          "flex w-full flex-col gap-1 rounded-md border-l-2 px-3 py-2 text-left text-sm transition-all hover:bg-[hsl(var(--accent))]",
          active
            ? "border-l-[hsl(var(--primary))] bg-[hsl(var(--accent))]"
            : "border-l-transparent",
        )}
      >
        <div className="flex items-center gap-2">
          {session.status === "running" && (
            <Loader2
              size={12}
              className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
            />
          )}
          <span className="truncate text-[13px] font-medium leading-snug">
            {getSessionLabel(session)}
          </span>
          {isReplay ? (
            <span
              className="h-[5px] w-[5px] shrink-0 rounded-full bg-[hsl(var(--swf-warning))]"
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
      {session.viewer_role !== "viewer" ? (
        <div className="hover-row-actions pr-1">
          <SessionBranchesButton session={session} sessionId={session.id} onCheckout={onClick} />
        </div>
      ) : null}
    </div>
  )
}
