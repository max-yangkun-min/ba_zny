import { useSession } from "@agent/core"
import { ChevronDown, ChevronRight, Loader2, Plus } from "lucide-react"
import { useEffect, useEffectEvent, useRef, useState } from "react"
import { cn } from "@/lib/utils"
import { SessionListItem } from "./SessionListItem"

export function SessionDropdown() {
  const { sessions, activeSessionId, loading, createSession, setActiveSession } = useSession()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)

  const closeMenu = useEffectEvent(() => {
    setOpen(false)
  })

  useEffect(() => {
    if (!open) return

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (containerRef.current?.contains(target)) return
      closeMenu()
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeMenu()
      }
    }

    document.addEventListener("pointerdown", handlePointerDown)
    document.addEventListener("keydown", handleKeyDown)

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown)
      document.removeEventListener("keydown", handleKeyDown)
    }
  }, [open])

  const handleCreateSession = async () => {
    setCreating(true)
    setOpen(false)
    try {
      await createSession()
    } finally {
      setCreating(false)
    }
  }

  const handleSelectSession = (sessionId: string) => {
    setActiveSession(sessionId)
    setOpen(false)
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className={cn(
          "flex w-full items-center justify-between rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-left transition-all hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]",
          open && "border-[hsl(var(--ring))] bg-[hsl(var(--accent))]",
        )}
        aria-expanded={open}
        aria-haspopup="menu"
      >
        <span className="flex items-center gap-2 text-sm font-medium text-[hsl(var(--foreground))]">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <span>历史对话 ({sessions.length})</span>
        </span>
        {(loading || creating) && (
          <Loader2
            size={14}
            className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
          />
        )}
      </button>

      {open && (
        <div
          role="menu"
          className="absolute left-0 right-0 top-[calc(100%+0.5rem)] z-30 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] shadow-2xl"
        >
          <div className="max-h-[min(60vh,22rem)] overflow-y-auto p-1.5">
            {loading ? (
              <div className="flex items-center justify-center py-8 text-[hsl(var(--muted-foreground))]">
                <Loader2 size={16} className="animate-spin" />
              </div>
            ) : sessions.length === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                暂无历史会话
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                {sessions.map((session) => (
                  <SessionListItem
                    key={session.id}
                    session={session}
                    active={session.id === activeSessionId}
                    onClick={() => handleSelectSession(session.id)}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="border-t border-[hsl(var(--border))] p-1.5">
            <button
              type="button"
              onClick={() => void handleCreateSession()}
              disabled={creating}
              className="flex w-full items-center gap-2 rounded-xl border border-dashed border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-all hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {creating ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
              <span>新建会话</span>
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
