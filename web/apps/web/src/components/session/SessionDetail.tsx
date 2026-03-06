import { sessionsApi, useSession } from "@agent/core"
import type { SessionInfo } from "@agent/core"
import { FolderOpen, RotateCcw, Trash2 } from "lucide-react"
import { useEffect, useState } from "react"

export function SessionDetail({ session }: { session: SessionInfo }) {
  const dirPath = `workspace/${session.id}/`
  const { setActiveSession, deleteSession } = useSession()
  const [checkpoints, setCheckpoints] = useState<Array<{ id: string; content: string }>>([])

  useEffect(() => {
    sessionsApi.getSessionCheckpoints(session.id).then((items) => {
      setCheckpoints(items.map((item) => ({ id: item.id, content: item.content })))
    })
  }, [session.id])

  return (
    <div className="space-y-3 px-3 py-3">
      <div>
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

      <div className="space-y-2">
        <div className="text-[10px] uppercase tracking-wide text-[hsl(var(--muted-foreground))]">
          Checkpoints
        </div>
        <div className="flex max-h-36 flex-col gap-1 overflow-y-auto">
          {checkpoints.length === 0 && (
            <span className="text-xs text-[hsl(var(--muted-foreground))]">No checkpoints yet.</span>
          )}
          {checkpoints.map((checkpoint) => (
            <button
              key={checkpoint.id}
              type="button"
              onClick={async () => {
                await sessionsApi.rewindSession(session.id, checkpoint.id)
                setActiveSession(session.id)
              }}
              className="rounded-lg border border-[hsl(var(--border))] px-2 py-2 text-left transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]"
            >
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[hsl(var(--foreground))]">
                <RotateCcw size={11} />
                <span>{checkpoint.id.slice(0, 8)}</span>
              </div>
              <div className="mt-1 truncate text-[10px] text-[hsl(var(--muted-foreground))]">
                {checkpoint.content}
              </div>
            </button>
          ))}
        </div>
      </div>

      <button
        type="button"
        onClick={() => deleteSession(session.id)}
        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-[hsl(var(--destructive)/0.3)] px-3 py-2 text-xs text-[hsl(var(--destructive))] transition-colors hover:bg-[hsl(var(--destructive)/0.08)]"
      >
        <Trash2 size={12} />
        <span>Delete Session</span>
      </button>
    </div>
  )
}
