import { cn } from "@/lib/utils"
import { useChatStore, useSession, useSessionStore } from "@agent/core"
import { ChevronDown, ChevronRight, Loader2, Plus, Trash2 } from "lucide-react"
import { useCallback, useEffect, useRef, useState } from "react"
import { useLocation } from "wouter"
import { StatusBadge } from "../common/StatusBadge"

export function SessionDropdown() {
  const { sessions, activeSessionId, loading, createSession, deleteSession } = useSession()
  const activeMessages = useChatStore((state) =>
    activeSessionId ? state.messages[activeSessionId] : undefined,
  )
  const containerRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({})
  const isCurrentSessionEmpty =
    activeSessionId != null && activeMessages !== undefined && activeMessages.length === 0
  const [, navigate] = useLocation()

  const close = useCallback(() => setOpen(false), [])

  // Dismiss on outside click, Escape, scroll, and resize
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        close()
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close()
    }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    const onScroll = (e: Event) => {
      // Ignore scroll inside the dropdown menu itself
      if (containerRef.current?.contains(e.target as Node)) return
      close()
    }
    window.addEventListener("resize", close)
    window.addEventListener("scroll", onScroll, true)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("resize", close)
      window.removeEventListener("scroll", onScroll, true)
    }
  }, [open, close])

  const handleCreateSession = async () => {
    setCreating(true)
    close()
    try {
      const sessionId = await createSession()
      navigate(`/chat/${sessionId}`)
    } finally {
      setCreating(false)
    }
  }

  const handleSelectSession = (sessionId: string) => {
    close()
    if (sessionId === activeSessionId) {
      return
    }
    navigate(`/chat/${sessionId}`)
  }

  const handleDeleteSession = async (event: React.MouseEvent, sessionId: string) => {
    event.stopPropagation()
    setDeletingId(sessionId)
    const wasActive = sessionId === activeSessionId
    try {
      await deleteSession(sessionId)
      if (!wasActive) {
        return
      }

      const nextSessionId = useSessionStore.getState().activeSessionId
      if (nextSessionId) {
        navigate(`/chat/${nextSessionId}`, { replace: true })
        return
      }

      navigate("/chat", { replace: true })
    } finally {
      setDeletingId(null)
    }
  }

  const handleTogglePopover = () => {
    if (open) {
      close()
      return
    }

    // Calculate position before showing
    if (triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect()
      setMenuStyle({
        position: "fixed",
        top: `${rect.bottom + 8}px`,
        left: `${rect.left}px`,
        width: `${rect.width + 48}px`,
      })
    }
    setOpen(true)
  }

  return (
    <div ref={containerRef} className="relative flex items-center gap-2">
      <button
        ref={triggerRef}
        type="button"
        onClick={handleTogglePopover}
        className={cn(
          "flex min-w-0 flex-1 items-center justify-between rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-left transition-all hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]",
          open && "border-[hsl(var(--ring))] bg-[hsl(var(--accent))]",
        )}
        aria-expanded={open}
        aria-haspopup="menu"
      >
        <span className="flex items-center gap-2 text-sm font-medium text-[hsl(var(--foreground))]">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <span>历史对话 ({sessions.length})</span>
        </span>
        {loading && (
          <Loader2
            size={14}
            className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
          />
        )}
      </button>

      <button
        type="button"
        onClick={() => void handleCreateSession()}
        disabled={creating || isCurrentSessionEmpty}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-dashed border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-all hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
        aria-label="新建会话"
      >
        {creating ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
      </button>

      {open && (
        <div
          role="menu"
          style={menuStyle}
          className="z-50 m-0 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] text-[hsl(var(--popover-foreground))] shadow-2xl"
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
                  <SessionItem
                    key={session.id}
                    session={session}
                    active={session.id === activeSessionId}
                    deleting={deletingId === session.id}
                    onClick={() => handleSelectSession(session.id)}
                    onDelete={(e) => void handleDeleteSession(e, session.id)}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="border-t border-[hsl(var(--border))] p-1.5">
            <button
              type="button"
              onClick={() => void handleCreateSession()}
              disabled={creating || isCurrentSessionEmpty}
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

function SessionItem({
  session,
  active,
  deleting,
  onClick,
  onDelete,
}: {
  session: { id: string; status: string; intent?: string; viewer_role?: "owner" | "viewer" }
  active: boolean
  deleting: boolean
  onClick: () => void
  onDelete: (e: React.MouseEvent) => void
}) {
  const isViewer = session.viewer_role === "viewer"

  return (
    <div
      role="menuitem"
      tabIndex={0}
      onClick={deleting ? undefined : onClick}
      onKeyDown={(e) => {
        if (!deleting && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault()
          onClick()
        }
      }}
      className={cn(
        "group flex w-full cursor-pointer items-center gap-2 rounded-md border-l-2 px-3 py-2 text-left text-sm transition-all hover:bg-[hsl(var(--accent))]",
        active ? "border-l-[hsl(var(--primary))] bg-[hsl(var(--accent))]" : "border-l-transparent",
        deleting && "pointer-events-none opacity-50",
      )}
    >
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[13px] font-medium leading-snug">
            {session.intent || "新会话"}
          </span>
        </div>
        <div className="mt-1 flex items-center gap-2">
          <StatusBadge status={session.status} />
          <span className="font-mono text-[10px] text-[hsl(var(--muted-foreground))]">
            {session.id.slice(0, 8)}
          </span>
        </div>
      </div>

      {deleting ? (
        <Loader2 size={14} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
      ) : !isViewer ? (
        <button
          type="button"
          onClick={onDelete}
          className="shrink-0 rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-0 transition-all hover:bg-[hsl(var(--destructive)/0.1)] hover:text-[hsl(var(--destructive))] group-hover:opacity-100"
          aria-label="删除会话"
        >
          <Trash2 size={13} />
        </button>
      ) : null}
    </div>
  )
}
