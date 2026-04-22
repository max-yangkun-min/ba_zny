import { cn } from "@/lib/utils"
import { type SessionInfo, useChatStore, useSession, useSessionStore } from "@agent/core"
import { ChevronDown, ChevronRight, Loader2, Plus, Search, Trash2 } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  SESSION_GROUP_LABELS,
  SESSION_GROUPS,
  formatRelativeTime,
  getSessionLabel,
  getSessionGroup,
  getSessionTimestamp,
  getStatusMeta,
  shouldShowSessionInHistory,
  type SessionGroupKey,
} from "./session-utils"

export function SessionDropdown() {
  const { sessions, activeSessionId, loading, createSession, deleteSession } = useSession()
  const activeMessages = useChatStore((state) =>
    activeSessionId ? state.messages[activeSessionId] : undefined,
  )
  const containerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({})
  const isCurrentSessionEmpty =
    activeSessionId != null && activeMessages !== undefined && activeMessages.length === 0
  const [, navigate] = useLocation()

  const close = useCallback(() => {
    setOpen(false)
    setSearchQuery("")
  }, [])

  useEffect(() => {
    if (!open) return

    const onPointerDown = (event: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        close()
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        close()
      }
    }

    const onScroll = (event: Event) => {
      if (containerRef.current?.contains(event.target as Node)) {
        return
      }
      close()
    }

    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    window.addEventListener("resize", close)
    window.addEventListener("scroll", onScroll, true)

    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("resize", close)
      window.removeEventListener("scroll", onScroll, true)
    }
  }, [open, close])

  useEffect(() => {
    if (!open) {
      return
    }

    const frame = window.requestAnimationFrame(() => {
      searchInputRef.current?.focus()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [open])

  const groupedSessions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase()
    const visibleSessions = sessions.filter(shouldShowSessionInHistory)
    const sortedSessions = [...visibleSessions].sort((left, right) => {
      return getSessionTimestamp(right) - getSessionTimestamp(left)
    })
    const filteredSessions = query
      ? sortedSessions.filter((session) => (session.intent ?? "").toLowerCase().includes(query))
      : sortedSessions

    const now = new Date()
    const buckets: Record<SessionGroupKey, SessionInfo[]> = {
      today: [],
      yesterday: [],
      week: [],
      older: [],
    }

    for (const session of filteredSessions) {
      buckets[getSessionGroup(getSessionTimestamp(session), now)].push(session)
    }

    return SESSION_GROUPS.map((key) => ({
      key,
      label: SESSION_GROUP_LABELS[key],
      sessions: buckets[key],
    })).filter((group) => group.sessions.length > 0)
  }, [searchQuery, sessions])

  const visibleSessionCount = groupedSessions.reduce((sum, group) => sum + group.sessions.length, 0)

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

    if (triggerRef.current) {
      const rect = triggerRef.current.getBoundingClientRect()
      const desiredWidth = Math.max(rect.width + 80, 340)
      const maxWidth = window.innerWidth - 16
      const width = Math.min(desiredWidth, maxWidth)
      const left = Math.min(rect.left, window.innerWidth - width - 8)
      setMenuStyle({
        position: "fixed",
        top: `${rect.bottom + 8}px`,
        left: `${Math.max(8, left)}px`,
        width: `${width}px`,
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
          "flex min-w-0 flex-1 items-center justify-between rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-left transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]",
          open && "border-[hsl(var(--ring))] bg-[hsl(var(--accent))]",
        )}
        aria-expanded={open}
        aria-haspopup="menu"
      >
        <span className="flex items-center gap-2 text-sm font-medium text-[hsl(var(--foreground))]">
          {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          <span>历史对话 ({visibleSessionCount})</span>
        </span>
        {loading ? (
          <Loader2
            size={14}
            className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
          />
        ) : null}
      </button>

      <button
        type="button"
        onClick={() => void handleCreateSession()}
        disabled={creating || isCurrentSessionEmpty}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-dashed border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
        aria-label="新建会话"
      >
        {creating ? <Loader2 size={15} className="animate-spin" /> : <Plus size={15} />}
      </button>

      {open ? (
        <div
          role="menu"
          style={menuStyle}
          className="z-50 m-0 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] text-[hsl(var(--popover-foreground))] shadow-2xl"
        >
          <div className="border-b border-[hsl(var(--border))] p-2">
            <label className="flex items-center gap-2 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-colors focus-within:border-[hsl(var(--ring))] focus-within:ring-1 focus-within:ring-[hsl(var(--ring))]">
              <span className="sr-only">搜索对话</span>
              <Search size={14} />
              <input
                ref={searchInputRef}
                type="search"
                aria-label="搜索对话"
                autoComplete="off"
                spellCheck={false}
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                placeholder="搜索对话主题…"
                className="w-full bg-transparent text-[hsl(var(--foreground))] outline-none placeholder:text-[hsl(var(--muted-foreground))]"
              />
            </label>
          </div>

          <div className="max-h-[min(60vh,24rem)] overflow-y-auto p-1.5">
            {loading ? (
              <div className="flex items-center justify-center py-8 text-[hsl(var(--muted-foreground))]">
                <Loader2 size={16} className="animate-spin" />
              </div>
            ) : visibleSessionCount === 0 && searchQuery.trim().length === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                暂无历史会话
              </div>
            ) : visibleSessionCount === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                没有匹配的对话
              </div>
            ) : (
              <div className="space-y-3">
                {groupedSessions.map((group) => (
                  <div key={group.key}>
                    <div className="px-3 pb-1 text-[10px] font-medium uppercase tracking-[0.12em] text-[hsl(var(--muted-foreground))]">
                      {group.label}
                    </div>
                    <div className="flex flex-col gap-0.5">
                      {group.sessions.map((session) => (
                        <SessionItem
                          key={session.id}
                          session={session}
                          active={session.id === activeSessionId}
                          deleting={deletingId === session.id}
                          relativeTime={formatRelativeTime(getSessionTimestamp(session))}
                          onClick={() => handleSelectSession(session.id)}
                          onDelete={(event) => void handleDeleteSession(event, session.id)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="border-t border-[hsl(var(--border))] p-1.5">
            <button
              type="button"
              onClick={() => void handleCreateSession()}
              disabled={creating || isCurrentSessionEmpty}
              className="flex w-full items-center gap-2 rounded-xl border border-dashed border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {creating ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
              <span>新建会话</span>
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function SessionItem({
  session,
  active,
  deleting,
  relativeTime,
  onClick,
  onDelete,
}: {
  session: SessionInfo
  active: boolean
  deleting: boolean
  relativeTime: string
  onClick: () => void
  onDelete: (event: React.MouseEvent) => void
}) {
  const isViewer = session.viewer_role === "viewer"
  const statusMeta = getStatusMeta(session.status)

  return (
    <div
      role="menuitem"
      tabIndex={0}
      onClick={deleting ? undefined : onClick}
      onKeyDown={(event) => {
        if (!deleting && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault()
          onClick()
        }
      }}
      className={cn(
        "group flex w-full cursor-pointer items-center gap-2 rounded-xl border-l-2 px-3 py-2.5 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]",
        active ? "border-l-[hsl(var(--primary))] bg-[hsl(var(--accent))]" : "border-l-transparent",
        deleting && "pointer-events-none opacity-50",
      )}
      aria-current={active ? "true" : undefined}
    >
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium leading-snug text-[hsl(var(--foreground))]">
          {getSessionLabel(session)}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5",
              statusMeta.toneClass,
            )}
          >
            <span className={cn("inline-block h-1.5 w-1.5 rounded-full", statusMeta.dotClass)} />
            <span>{statusMeta.label}</span>
          </span>
          <span>{relativeTime}</span>
          {isViewer ? (
            <span className="rounded-full border border-[hsl(var(--border))] px-2 py-0.5">
              只读
            </span>
          ) : null}
        </div>
      </div>

      {deleting ? (
        <Loader2 size={14} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
      ) : !isViewer ? (
        <button
          type="button"
          onClick={onDelete}
          className="shrink-0 rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--destructive)/0.1)] hover:text-[hsl(var(--destructive))] group-hover:opacity-100"
          aria-label="删除会话"
        >
          <Trash2 size={13} />
        </button>
      ) : null}
    </div>
  )
}
