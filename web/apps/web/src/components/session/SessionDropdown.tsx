import { cn } from "@/lib/utils"
import { BizRoleSelectDialog } from "./BizRoleSelectDialog"
import {
  type BizRole,
  type SessionInfo,
  sessionsApi,
  solutionsApi,
  useSession,
  useSessionStore,
} from "@/agent"
import { useQueryClient } from "@tanstack/react-query"
import * as Tooltip from "@radix-ui/react-tooltip"
import {
  ChevronDown,
  ChevronRight,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  Upload,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useLocation } from "wouter"
import {
  formatRelativeTime,
  getSessionLabel,
  getSessionTimestamp,
  getDisplaySessionStatus,
  getStatusMeta,
  isDefaultSessionWorkspace,
  isReplaySession,
} from "./session-utils"
import {
  createSolutionSelection,
  filterSessionsBySelectedSolution,
  findNextSessionForSelectedSolution,
  GENERAL_CHAT_SOLUTION_ID,
  getSelectedSolutionFromSession,
  getSessionRoute,
  getSolutionSessionRoute,
  groupSessionsByTime,
} from "./session-list-utils"
import { useSessionImport } from "./useSessionImport"
import { publishedSolutionRefId } from "@/lib/solution-route"

function focusTitleInputOnMount(element: HTMLInputElement | null) {
  element?.focus()
}

type SessionDropdownProps = {
  compact?: boolean
  solutionId?: string | null
  solutionRef?: SessionInfo["solution_ref"]
  solutionSnapshotSessionId?: string
  menuPlacement?: "bottom" | "top"
}

export function SessionDropdown({
  compact = false,
  solutionId,
  solutionRef,
  solutionSnapshotSessionId,
  menuPlacement = "bottom",
}: SessionDropdownProps) {
  const { sessions, activeSessionId, loading, deleteSession } = useSession()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
  const pinSession = useSessionStore((state) => state.pinSession)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [pinningId, setPinningId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [menuStyle, setMenuStyle] = useState<React.CSSProperties>({})
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [roleChoices, setRoleChoices] = useState<BizRole[] | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const activeSession = sessions.find((session) => session.id === activeSessionId) ?? null
  const explicitSolutionId = solutionId?.trim() || null
  const selectedSolution = useMemo(
    () => {
      if (!explicitSolutionId) return getSelectedSolutionFromSession(activeSession)
      if (!solutionSnapshotSessionId) {
        return { kind: "legacy" as const, solutionId: explicitSolutionId }
      }
      return createSolutionSelection(
        explicitSolutionId,
        solutionRef,
        solutionSnapshotSessionId,
      )
    },
    [activeSession, explicitSolutionId, solutionRef, solutionSnapshotSessionId],
  )
  const currentSolutionId = selectedSolution?.solutionId ?? null
  const sessionImport = useSessionImport({ selectedSolution })
  const [, navigate] = useLocation()

  const close = useCallback(() => {
    setOpen(false)
    setSearchQuery("")
    setEditingSessionId(null)
    setTitleDraft("")
  }, [])

  function beginEditTitle(session: SessionInfo) {
    setEditingSessionId(session.id)
    setTitleDraft(session.intent?.trim() ?? "")
  }

  function cancelEditTitle() {
    setEditingSessionId(null)
    setTitleDraft("")
  }

  async function saveTitle(session: SessionInfo) {
    const next = titleDraft.trim()
    if (titleSaving) return
    if (next === (session.intent ?? "").trim()) {
      cancelEditTitle()
      return
    }
    setTitleSaving(true)
    try {
      const updated = await sessionsApi.updateSession(session.id, { intent: next })
      patchSession(session.id, {
        intent: updated.intent,
        updated_at: updated.updated_at,
      })
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
      cancelEditTitle()
    } finally {
      setTitleSaving(false)
    }
  }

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
    const visibleSessions = filterSessionsBySelectedSolution(sessions, selectedSolution)
    const filteredSessions = query
      ? visibleSessions.filter((session) => (session.intent ?? "").toLowerCase().includes(query))
      : visibleSessions

    return groupSessionsByTime(filteredSessions, { includePinned: true })
  }, [searchQuery, selectedSolution, sessions])

  const visibleSessionCount = groupedSessions.reduce((sum, group) => sum + group.sessions.length, 0)

  const createSolutionSession = async (bizRoleId: string | null) => {
    if (!currentSolutionId || !selectedSolution) return
    if (selectedSolution.kind === "legacy") return
    const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
      ...(selectedSolution.kind === "published"
        ? { solution_ref: selectedSolution.solutionRef }
        : { solution_snapshot_session_id: selectedSolution.snapshotSessionId }),
      biz_role_id: bizRoleId,
    })
    const now = new Date().toISOString()
    useSessionStore.getState().registerCreatedSession({
      id: sessionId,
      intent: "",
      status: "created",
      created_at: now,
      updated_at: now,
      solution_id: currentSolutionId,
      solution_ref:
        selectedSolution.kind === "published" ? selectedSolution.solutionRef : null,
      biz_role_id: bizRoleId,
    })
    useSessionStore.getState().setActiveSession(sessionId)
    await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    navigate(getSolutionSessionRoute(currentSolutionId, sessionId))
  }

  const handleCreateSession = async () => {
    setCreating(true)
    close()
    try {
      if (!currentSolutionId) {
        const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
          solution_id: GENERAL_CHAT_SOLUTION_ID,
        })
        const now = new Date().toISOString()
        useSessionStore.getState().registerCreatedSession({
          id: sessionId,
          intent: "",
          status: "created",
          created_at: now,
          updated_at: now,
          solution_id: GENERAL_CHAT_SOLUTION_ID,
        })
        useSessionStore.getState().setActiveSession(sessionId)
        await queryClient.invalidateQueries({ queryKey: ["sessions"] })
        navigate(`/chat/${sessionId}`)
        return
      }
      if (!selectedSolution || selectedSolution.kind === "legacy") return
      if (selectedSolution.kind === "snapshot") {
        await createSolutionSession(null)
        return
      }

      const roles = await solutionsApi.fetchSolutionBizRoles(
        publishedSolutionRefId(selectedSolution.solutionRef),
      )
      if (roles.length === 1) {
        await createSolutionSession(roles[0]?.id ?? null)
        return
      }
      if (roles.length > 1) {
        setRoleChoices(roles)
        return
      }
      await createSolutionSession(null)
    } finally {
      setCreating(false)
    }
  }

  const handleSelectSession = (session: SessionInfo) => {
    close()
    if (session.id === activeSessionId) {
      return
    }
    navigate(getSessionRoute(session))
  }

  const handleDeleteSession = async (
    event: React.MouseEvent,
    sessionId: string,
    sessionTitle?: string,
  ) => {
    event.stopPropagation()
    const label = (sessionTitle ?? "").trim() || "该对话"
    if (!window.confirm(`确定删除「${label}」吗？删除后不可恢复。`)) {
      return
    }
    const session = sessions.find((item) => item.id === sessionId)
    const deleteWorkspace =
      session != null &&
      isDefaultSessionWorkspace(session) &&
      window.confirm(session.chat_group_id ? "是否同时删除工作文件？如果使用分组共享目录，其他会话也会失去这些文件。" : "是否同时删除“智能助手工作空间”中这个对话的文件？")
    setDeletingId(sessionId)
    const wasActive = sessionId === activeSessionId

    try {
      await deleteSession(sessionId, { deleteWorkspace })
      if (!wasActive) {
        return
      }

      const nextSession = findNextSessionForSelectedSolution(
        useSessionStore.getState().sessions,
        sessionId,
        selectedSolution,
      )
      if (nextSession) {
        useSessionStore.getState().setActiveSession(nextSession.id)
        navigate(getSessionRoute(nextSession), { replace: true })
        return
      }

      navigate("/chat", { replace: true })
    } finally {
      setDeletingId(null)
    }
  }

  const handleTogglePin = async (event: React.MouseEvent, session: SessionInfo) => {
    event.stopPropagation()
    if (pinningId) return
    setPinningId(session.id)
    try {
      await pinSession(session.id, !session.is_pinned)
      await queryClient.invalidateQueries({ queryKey: ["sessions"] })
    } finally {
      setPinningId(null)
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
      const verticalStyle =
        menuPlacement === "top"
          ? { bottom: `${window.innerHeight - rect.top + 8}px` }
          : { top: `${rect.bottom + 8}px` }
      setMenuStyle({
        position: "fixed",
        ...verticalStyle,
        left: `${Math.max(8, left)}px`,
        width: `${width}px`,
      })
    }

    setOpen(true)
  }

  return (
    <div ref={containerRef} className={cn("relative flex items-center", compact ? "gap-1" : "gap-2")}>
      <button
        ref={triggerRef}
        type="button"
        onClick={handleTogglePopover}
        className={cn(
          "flex min-w-0 flex-1 items-center justify-between rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2.5 text-left transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]",
          compact && "rounded-md px-2 py-1.5",
          open && "border-[hsl(var(--ring))] bg-[hsl(var(--accent))]",
        )}
        aria-expanded={open}
        aria-haspopup="menu"
      >
        <span
          className={cn(
            "flex min-w-0 items-center gap-2 font-medium text-[hsl(var(--foreground))]",
            compact ? "text-xs" : "text-sm",
          )}
        >
          {open ? <ChevronDown size={compact ? 13 : 15} /> : <ChevronRight size={compact ? 13 : 15} />}
          <span>历史对话 ({visibleSessionCount})</span>
        </span>
        {loading ? (
          <Loader2
            size={compact ? 13 : 14}
            className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]"
          />
        ) : null}
      </button>

      <button
        type="button"
        onClick={() => void handleCreateSession()}
        disabled={creating}
        className={cn(
          "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-dashed border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60",
          compact && "h-8 w-8 rounded-md",
        )}
        aria-label="新建对话"
        title="新建对话"
      >
        {creating ? (
          <Loader2 size={compact ? 13 : 15} className="animate-spin" />
        ) : (
          <Plus size={compact ? 13 : 15} />
        )}
      </button>

      {roleChoices ? (
        <BizRoleSelectDialog
          roles={roleChoices}
          onClose={() => setRoleChoices(null)}
          onSelect={(bizRoleId) => {
            setRoleChoices(null)
            setCreating(true)
            void createSolutionSession(bizRoleId).finally(() => setCreating(false))
          }}
        />
      ) : null}

      {open ? (
        <div
          role="menu"
          style={menuStyle}
          className="z-50 m-0 overflow-hidden rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]"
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
                          pinning={pinningId === session.id}
                          isEditing={editingSessionId === session.id}
                          titleDraft={titleDraft}
                          titleSaving={titleSaving}
                          relativeTime={formatRelativeTime(getSessionTimestamp(session))}
                          onClick={() => handleSelectSession(session)}
                          onDelete={(event) =>
                            void handleDeleteSession(event, session.id, getSessionLabel(session))
                          }
                          onTogglePin={(event) => void handleTogglePin(event, session)}
                          onBeginEdit={() => beginEditTitle(session)}
                          onCancelEdit={cancelEditTitle}
                          onDraftChange={setTitleDraft}
                          onSaveTitle={() => void saveTitle(session)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="border-t border-[hsl(var(--border))] p-1.5">
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => void handleCreateSession()}
                disabled={creating}
                className="flex flex-[3] items-center gap-2 rounded-xl border border-dashed border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {creating ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />}
                <span>新建对话</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  close()
                  sessionImport.openImportFile()
                }}
                disabled={sessionImport.importing || sessionImport.previewing}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-dashed border-[hsl(var(--border))] px-2 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {sessionImport.importing || sessionImport.previewing ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Upload size={14} />
                )}
                <span>导入</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {sessionImport.input}
    </div>
  )
}

function SessionItem({
  session,
  active,
  deleting,
  pinning,
  isEditing,
  titleDraft,
  titleSaving,
  relativeTime,
  onClick,
  onDelete,
  onTogglePin,
  onBeginEdit,
  onCancelEdit,
  onDraftChange,
  onSaveTitle,
}: {
  session: SessionInfo
  active: boolean
  deleting: boolean
  pinning: boolean
  isEditing: boolean
  titleDraft: string
  titleSaving: boolean
  relativeTime: string
  onClick: () => void
  onDelete: (event: React.MouseEvent) => void
  onTogglePin: (event: React.MouseEvent) => void
  onBeginEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (value: string) => void
  onSaveTitle: () => void
}) {
  const isViewer = session.viewer_role === "viewer"
  const statusMeta = getStatusMeta(getDisplaySessionStatus(session))
  const isReplay = isReplaySession(session)
  const isPinned = Boolean(session.is_pinned)

  return (
    <div
      role="menuitem"
      tabIndex={isEditing ? -1 : 0}
      onClick={deleting || isEditing ? undefined : onClick}
      onKeyDown={(event) => {
        if (deleting || isEditing) {
          return
        }
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault()
          onClick()
        }
      }}
      className={cn(
        "group flex w-full items-center gap-2 rounded-xl border-l-2 px-3 py-2.5 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]",
        !isEditing && "cursor-pointer",
        active ? "border-l-[hsl(var(--primary))] bg-[hsl(var(--accent))]" : "border-l-transparent",
        deleting && "pointer-events-none opacity-50",
      )}
      aria-current={active ? "true" : undefined}
    >
      {isEditing ? (
        <div className="min-w-0 flex-1">
          <input
            ref={focusTitleInputOnMount}
            type="text"
            aria-label="编辑对话名称"
            value={titleDraft}
            disabled={titleSaving}
            onChange={(event) => onDraftChange(event.target.value)}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === "Enter") {
                event.preventDefault()
                onSaveTitle()
              }
              if (event.key === "Escape") {
                event.preventDefault()
                onCancelEdit()
              }
            }}
            onClick={(event) => event.stopPropagation()}
            className="w-full min-w-0 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-[13px] text-[hsl(var(--foreground))] outline-none transition-colors focus:border-[hsl(var(--ring))] disabled:opacity-60"
            placeholder="对话名称"
          />
        </div>
      ) : (
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="truncate text-[13px] font-medium leading-snug text-[hsl(var(--foreground))]">
              {getSessionLabel(session)}
            </div>
            {isReplay ? (
              <Tooltip.Provider delayDuration={150}>
                <Tooltip.Root>
                  <Tooltip.Trigger asChild>
                    <span
                      className="h-[5px] w-[5px] shrink-0 rounded-full bg-[hsl(var(--swf-warning))]"
                      aria-label="当前属于回放模式"
                    />
                  </Tooltip.Trigger>
                  <Tooltip.Portal>
                    <Tooltip.Content
                      side="top"
                      className="z-[60] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2 py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-[var(--swf-shadow-overlay)]"
                    >
                      当前属于回放模式
                      <Tooltip.Arrow className="fill-[hsl(var(--popover))]" />
                    </Tooltip.Content>
                  </Tooltip.Portal>
                </Tooltip.Root>
              </Tooltip.Provider>
            ) : null}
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
      )}

      {deleting ? (
        <Loader2 size={14} className="shrink-0 animate-spin text-[hsl(var(--muted-foreground))]" />
      ) : isEditing ? null : !isViewer ? (
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={onTogglePin}
            disabled={pinning}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] disabled:opacity-60 group-hover:opacity-100"
            aria-label={isPinned ? "取消置顶对话" : "置顶对话"}
            title={isPinned ? "取消置顶" : "置顶"}
          >
            {pinning ? (
              <Loader2 size={14} className="animate-spin" />
            ) : isPinned ? (
              <PinOff size={14} />
            ) : (
              <Pin size={14} />
            )}
          </button>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation()
              onBeginEdit()
            }}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] group-hover:opacity-100"
            aria-label="修改对话名称"
            title="修改名称"
          >
            <Pencil size={14} />
          </button>
          <button
            type="button"
            onClick={onDelete}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--destructive)/0.1)] hover:text-[hsl(var(--destructive))] group-hover:opacity-100"
            aria-label="删除会话"
          >
            <Trash2 size={14} />
          </button>
        </div>
      ) : null}
    </div>
  )
}
