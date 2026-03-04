import type { SessionInfo } from "@agent/core"
import { FolderOpen } from "lucide-react"

export function SessionDetail({ session }: { session: SessionInfo }) {
  const dirPath = `workspace/${session.id}/`

  return (
    <div className="px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-[hsl(var(--muted-foreground))]">
        <FolderOpen size={12} />
        <span className="truncate font-mono text-[11px]">{dirPath}</span>
      </div>
      {session.intent && (
        <p className="mt-1 truncate text-xs text-[hsl(var(--muted-foreground))]">
          {session.intent}
        </p>
      )}
    </div>
  )
}
