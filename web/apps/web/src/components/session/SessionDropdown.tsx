import { cn } from "@/lib/utils"
import { type SessionInfo, sessionsApi, useChatStore, useSession, useSessionStore } from "@agent/core"
import { useQueryClient } from "@tanstack/react-query"
import * as Tooltip from "@radix-ui/react-tooltip"
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Layout,
  Loader2,
  Pencil,
  PenTool,
  Plus,
  Search,
  Trash2,
  Upload,
  Wrench,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import {
  SESSION_GROUP_LABELS,
  SESSION_GROUPS,
  formatRelativeTime,
  getSessionLabel,
  getSessionGroup,
  getSessionTimestamp,
  getDisplaySessionStatus,
  getStatusMeta,
  isReplaySession,
  shouldShowSessionInHistory,
  type SessionGroupKey,
} from "./session-utils"

function focusTitleInputOnMount(element: HTMLInputElement | null) {
  element?.focus()
}

export function SessionDropdown() {
  const { sessions, activeSessionId, loading, createSession, deleteSession } = useSession()
  const queryClient = useQueryClient()
  const patchSession = useSessionStore((state) => state.patchSession)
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
  const [importing, setImporting] = useState(false)
  const [previewing, setPreviewing] = useState(false)
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null)
  const [titleDraft, setTitleDraft] = useState("")
  const [titleSaving, setTitleSaving] = useState(false)
  const [previewData, setPreviewData] = useState<sessionsApi.ImportPreview | null>(null)
  const [previewFile, setPreviewFile] = useState<File | null>(null)
  const importFileRef = useRef<HTMLInputElement | null>(null)
  const isCurrentSessionEmpty =
    activeSessionId != null && activeMessages !== undefined && activeMessages.length === 0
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

  const handleImportFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return

    setPreviewing(true)
    close()
    try {
      const preview = await sessionsApi.previewImport(file)
      setPreviewData(preview)
      setPreviewFile(file)
    } catch (err) {
      toast.error(`解析失败: ${(err as Error).message}`)
    } finally {
      setPreviewing(false)
    }
  }

  const handleConfirmImport = async () => {
    if (!previewFile) return
    setImporting(true)
    try {
      const name = previewFile.name.replace(/\.zip$/i, "")
      const { session_id: sessionId } = await sessionsApi.importSession(previewFile, name)
      toast.success("会话导入成功")
      setPreviewData(null)
      setPreviewFile(null)
      navigate(`/chat/${sessionId}`)
    } catch (err) {
      toast.error(`导入失败: ${(err as Error).message}`)
    } finally {
      setImporting(false)
    }
  }

  const handleCancelPreview = () => {
    setPreviewData(null)
    setPreviewFile(null)
  }

  const handleSelectSession = (sessionId: string) => {
    close()
    if (sessionId === activeSessionId) {
      return
    }
    navigate(`/chat/${sessionId}`)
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
                          isEditing={editingSessionId === session.id}
                          titleDraft={titleDraft}
                          titleSaving={titleSaving}
                          relativeTime={formatRelativeTime(getSessionTimestamp(session))}
                          onClick={() => handleSelectSession(session.id)}
                          onDelete={(event) =>
                            void handleDeleteSession(event, session.id, getSessionLabel(session))
                          }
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
                disabled={creating || isCurrentSessionEmpty}
                className="flex flex-[3] items-center gap-2 rounded-xl border border-dashed border-[hsl(var(--border))] px-3 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {creating ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                <span>新建会话</span>
              </button>
              <button
                type="button"
                onClick={() => importFileRef.current?.click()}
                disabled={importing || previewing}
                className="flex flex-1 items-center justify-center gap-1.5 rounded-xl border border-dashed border-[hsl(var(--border))] px-2 py-2 text-sm text-[hsl(var(--muted-foreground))] transition-colors hover:border-[hsl(var(--ring))] hover:text-[hsl(var(--primary))] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {importing || previewing ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
                <span>导入</span>
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <input
        ref={importFileRef}
        type="file"
        accept=".zip"
        className="hidden"
        onChange={(e) => void handleImportFileChange(e)}
      />
      {previewData && previewFile && (
        <ImportPreviewDialog
          fileName={previewFile.name}
          preview={previewData}
          importing={importing}
          onConfirm={() => void handleConfirmImport()}
          onCancel={handleCancelPreview}
        />
      )}
    </div>
  )
}

function ImportPreviewDialog({
  fileName,
  preview,
  importing,
  onConfirm,
  onCancel,
}: {
  fileName: string
  preview: sessionsApi.ImportPreview
  importing: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  type TabKey = "messages" | "skills" | "scenario"
  const hasScenario = preview.scenario != null
  const [activeTab, setActiveTab] = useState<TabKey>("messages")

  const tabs: { key: TabKey; label: string; icon: React.ReactNode; count?: number }[] = [
    { key: "messages", label: "用户消息", icon: <FileText size={12} />, count: preview.user_messages.length },
    { key: "skills", label: "涉及 Skill", icon: <Wrench size={12} />, count: preview.skills.length },
  ]
  if (hasScenario) {
    tabs.push({ key: "scenario", label: "关联场景", icon: <Layout size={12} /> })
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
      onClick={onCancel}
      onKeyDown={(e) => {
        if (e.key === "Escape") onCancel()
      }}
    >
      <div
        className="w-full max-w-lg rounded-2xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        <div className="border-b border-[hsl(var(--border))] px-5 py-4">
          <h3 className="text-base font-semibold text-[hsl(var(--foreground))]">
            导入会话预览
          </h3>
          <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            {fileName} · {preview.turn_count} 轮对话
          </p>
        </div>

        {/* Tab 栏 */}
        <div className="flex border-b border-[hsl(var(--border))]">
          {tabs.map((tab) => (
            <button
              key={tab.key}
              type="button"
              onClick={() => setActiveTab(tab.key)}
              className={cn(
                "flex flex-1 items-center justify-center gap-1.5 px-4 py-2.5 text-xs font-medium transition-colors",
                activeTab === tab.key
                  ? "border-b-2 border-[hsl(var(--primary))] text-[hsl(var(--foreground))]"
                  : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]",
              )}
            >
              {tab.icon}
              {tab.label}
              {tab.count != null && tab.count > 0 && (
                <span className="rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px]">
                  {tab.count}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* Tab 内容 */}
        <div className="max-h-[min(50vh,20rem)] overflow-y-auto px-5 py-4">
          {/* 用户消息 */}
          {activeTab === "messages" && (
            preview.user_messages.length > 0 ? (
              <div className="space-y-1.5">
                {preview.user_messages.map((msg, i) => (
                  <div
                    key={i}
                    className="rounded-lg bg-[hsl(var(--muted))] px-3 py-2 text-xs text-[hsl(var(--foreground))] leading-relaxed"
                  >
                    {msg}
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                未检测到用户消息
              </div>
            )
          )}

          {/* 涉及 Skill */}
          {activeTab === "skills" && (
            preview.skills.length > 0 ? (
              <div className="space-y-2">
                {preview.skills.map((skill) => (
                  <div
                    key={skill.path}
                    className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3 py-2.5"
                  >
                    <div className="flex items-center gap-2">
                      <Wrench size={12} className="shrink-0 text-blue-400" />
                      <span className="text-xs font-medium text-[hsl(var(--foreground))]">{skill.name}</span>
                      <span className="ml-auto font-mono text-[10px] text-[hsl(var(--muted-foreground))]">{skill.path}</span>
                    </div>
                    {skill.description && (
                      <p className="mt-1.5 pl-5 text-[11px] leading-relaxed text-[hsl(var(--muted-foreground))]">
                        {skill.description}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-6 text-center text-sm text-[hsl(var(--muted-foreground))]">
                未检测到技能
              </div>
            )
          )}

          {/* 关联场景 */}
          {activeTab === "scenario" && preview.scenario && (
            <div className="space-y-3">
              <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-4 py-3">
                <div className="flex items-center gap-2">
                  <Layout size={14} className="shrink-0 text-amber-400" />
                  <span className="text-sm font-semibold text-[hsl(var(--foreground))]">
                    {preview.scenario.scenario?.name || "未命名场景"}
                  </span>
                </div>

                {preview.scenario.generated_at && (
                  <p className="mt-1.5 pl-6 text-[10px] text-[hsl(var(--muted-foreground))]">
                    生成时间: {new Date(preview.scenario.generated_at).toLocaleString()}
                  </p>
                )}
              </div>

              {/* 场景关联技能 */}
              {preview.scenario.skills && preview.scenario.skills.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--foreground))]">
                    <Wrench size={12} />
                    关联技能
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {preview.scenario.skills.map((s) => (
                      <span
                        key={s}
                        className="inline-block rounded-full border border-blue-500/25 bg-blue-500/10 px-2 py-0.5 text-[10px] text-blue-300"
                      >
                        {s}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* 预览地址 */}
              {preview.scenario.preview_urls && preview.scenario.preview_urls.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--foreground))]">
                    <Search size={12} />
                    预览地址
                  </div>
                  <div className="space-y-1">
                    {preview.scenario.preview_urls.map((url) => (
                      <div
                        key={url}
                        className="truncate rounded border border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-2 py-1 font-mono text-[10px] text-[hsl(var(--muted-foreground))]"
                        title={url}
                      >
                        {url}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 初始化脚本 */}
              {preview.scenario.init_script && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--foreground))]">
                    <PenTool size={12} />
                    初始化脚本
                  </div>
                  <pre className="rounded-lg bg-[hsl(var(--muted))] px-3 py-2 font-mono text-[10px] text-[hsl(var(--foreground))] leading-relaxed overflow-x-auto">
                    {preview.scenario.init_script}
                  </pre>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t border-[hsl(var(--border))] px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={importing}
            className="rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={importing}
            className="flex items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 py-1.5 text-sm font-medium text-[hsl(var(--primary-foreground))] transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {importing && <Loader2 size={14} className="animate-spin" />}
            确认导入
          </button>
        </div>
      </div>
    </div>
  )
}

function SessionItem({
  session,
  active,
  deleting,
  isEditing,
  titleDraft,
  titleSaving,
  relativeTime,
  onClick,
  onDelete,
  onBeginEdit,
  onCancelEdit,
  onDraftChange,
  onSaveTitle,
}: {
  session: SessionInfo
  active: boolean
  deleting: boolean
  isEditing: boolean
  titleDraft: string
  titleSaving: boolean
  relativeTime: string
  onClick: () => void
  onDelete: (event: React.MouseEvent) => void
  onBeginEdit: () => void
  onCancelEdit: () => void
  onDraftChange: (value: string) => void
  onSaveTitle: () => void
}) {
  const isViewer = session.viewer_role === "viewer"
  const statusMeta = getStatusMeta(getDisplaySessionStatus(session))
  const isReplay = isReplaySession(session)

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
                      className="h-[5px] w-[5px] shrink-0 rounded-full bg-amber-400"
                      aria-label="当前属于回放模式"
                    />
                  </Tooltip.Trigger>
                  <Tooltip.Portal>
                    <Tooltip.Content
                      side="top"
                      className="z-[60] rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2 py-1 text-[11px] text-[hsl(var(--popover-foreground))] shadow-lg"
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
            onClick={(event) => {
              event.stopPropagation()
              onBeginEdit()
            }}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] group-hover:opacity-100"
            aria-label="修改对话名称"
            title="修改名称"
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            onClick={onDelete}
            className="rounded-md p-1 text-[hsl(var(--muted-foreground))] opacity-0 transition-[opacity,background-color,color] hover:bg-[hsl(var(--destructive)/0.1)] hover:text-[hsl(var(--destructive))] group-hover:opacity-100"
            aria-label="删除会话"
          >
            <Trash2 size={13} />
          </button>
        </div>
      ) : null}
    </div>
  )
}
