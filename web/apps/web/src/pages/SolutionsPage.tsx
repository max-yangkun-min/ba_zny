import {
  LayoutType,
  sessionsApi,
  solutionsApi,
  type BizRole,
  type SessionInfo,
  type Solution,
  useSessionStore,
} from "@/agent"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Clock3,
  Loader2,
  MessageSquare,
  Plus,
  SquarePen,
  Trash2,
  X,
} from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useLocation } from "wouter"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { cn } from "@/lib/utils"
import { isDefaultSessionWorkspace } from "@/components/session/session-utils"
import { solutionRouteSegment } from "@/lib/solution-route"

export function SolutionsPage() {
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const registerCreatedSession = useSessionStore((state) => state.registerCreatedSession)
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const [selectedSolutionId, setSelectedSolutionId] = useState<string | null>(null)
  const [creatingSolutionId, setCreatingSolutionId] = useState<string | null>(null)
  const [roleMenu, setRoleMenu] = useState<{ solution: Solution; roles: BizRole[] } | null>(null)
  const roleMenuRef = useRef<HTMLDivElement>(null)
  const { data: solutions = [], isLoading, error } = useQuery({
    queryKey: ["solutions", "list-page"],
    queryFn: () => solutionsApi.fetchSolutions(),
  })

  useEffect(() => {
    if (selectedSolutionId || solutions.length === 0) return
    setSelectedSolutionId(solutions[0]?.id ?? null)
  }, [selectedSolutionId, solutions])

  useEffect(() => {
    if (!roleMenu) return
    const closeOnPointerDown = (event: PointerEvent) => {
      if (!roleMenuRef.current?.contains(event.target as Node)) {
        setRoleMenu(null)
      }
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setRoleMenu(null)
      }
    }
    window.addEventListener("pointerdown", closeOnPointerDown)
    window.addEventListener("keydown", closeOnEscape)
    return () => {
      window.removeEventListener("pointerdown", closeOnPointerDown)
      window.removeEventListener("keydown", closeOnEscape)
    }
  }, [roleMenu])

  const selectedSolution =
    solutions.find((solution) => solution.id === selectedSolutionId) ?? solutions[0] ?? null
  const sessionsQuery = useQuery({
    queryKey: ["solutions", "sessions", selectedSolution?.id ?? null],
    queryFn: () => loadAllSolutionSessions(selectedSolution!.id),
    enabled: selectedSolution != null,
  })
  const solutionSessions = useMemo(
    () =>
      [...(sessionsQuery.data ?? [])].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at)),
    [sessionsQuery.data],
  )

  const createSolutionSession = async (solution: Solution, bizRoleId: string | null) => {
    setCreatingSolutionId(solution.id)
    try {
      const { session_id: sessionId } = await sessionsApi.createSessionWithRequest({
        intent: solution.name,
        solution_id: solution.id,
        biz_role_id: bizRoleId,
      })
      const now = new Date().toISOString()
      registerCreatedSession({
        id: sessionId,
        intent: solution.name,
        status: "created",
        created_at: now,
        updated_at: now,
        solution_id: solution.id,
        biz_role_id: bizRoleId,
        solution,
      })
      setActiveSession(sessionId)
      void queryClient.invalidateQueries({ queryKey: ["solutions", "sessions", solution.id] })
      navigate(`/sol/${solutionRouteSegment(solution.id)}/sess/${sessionId}`)
    } finally {
      setCreatingSolutionId(null)
      setRoleMenu(null)
    }
  }

  const handleCreate = async (solution: Solution) => {
    const roles = await solutionsApi.fetchSolutionBizRoles(solution.id)
    const selectableRoles = roles.filter((role) => role.id !== "default")
    if (selectableRoles.length > 1) {
      setRoleMenu({ solution, roles: selectableRoles })
      return
    }
    await createSolutionSession(solution, selectableRoles[0]?.id ?? roles[0]?.id ?? null)
  }

  const openSession = (solution: Solution, session: SessionInfo) => {
    setActiveSession(session.id)
    navigate(`/sol/${solutionRouteSegment(solution.id)}/sess/${session.id}`)
  }

  return (
    <main className="min-h-screen bg-[hsl(var(--background))] px-6 py-7 text-[hsl(var(--foreground))]">
      <div className="mx-auto flex h-[calc(100vh-3.5rem)] w-full max-w-6xl flex-col gap-5">
        <header className="flex shrink-0 items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/chat"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-[hsl(var(--border))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
              title="返回"
            >
              <ArrowLeft size={16} />
            </Link>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold">更多场景</h1>
              <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                选择场景，继续历史对话或创建新对话
              </p>
            </div>
          </div>
        </header>

        {isLoading ? (
          <CenteredState icon={<Loader2 size={16} className="animate-spin" />} text="加载中..." />
        ) : error ? (
          <CenteredState text={`加载失败：${(error as Error).message}`} />
        ) : selectedSolution ? (
          <section className="grid min-h-0 flex-1 grid-cols-[320px_minmax(0,1fr)] overflow-hidden rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
            <aside className="flex min-h-0 flex-col border-r border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.25)]">
              <div className="shrink-0 border-b border-[hsl(var(--border))] px-4 py-3">
                <div className="flex items-center gap-2 text-xs font-medium text-[hsl(var(--muted-foreground))]">
                  场景
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {solutions.map((solution) => (
                  <SolutionNavItem
                    key={solution.id}
                    solution={solution}
                    active={solution.id === selectedSolution.id}
                    sessionCount={solution.id === selectedSolution.id ? solutionSessions.length : undefined}
                    onSelect={() => {
                      if (solution.layout_type === LayoutType.SolutionApp) {
                        navigate(`/sol/${solutionRouteSegment(solution.id)}`)
                        return
                      }
                      setSelectedSolutionId(solution.id)
                      setRoleMenu(null)
                    }}
                  />
                ))}
              </div>
            </aside>

            <section className="flex min-h-0 flex-col">
              <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[hsl(var(--border))] px-5 py-4">
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <h2 className="truncate text-base font-semibold">{selectedSolution.name}</h2>
                    <SolutionSourceBadge source={selectedSolution.source} />
                  </div>
                  {selectedSolution.description ? (
                    <p className="mt-1 line-clamp-2 text-sm text-[hsl(var(--muted-foreground))]">
                      {selectedSolution.description}
                    </p>
                  ) : null}
                </div>
                <div ref={roleMenuRef} className="relative shrink-0">
                  <button
                    type="button"
                    disabled={creatingSolutionId === selectedSolution.id}
                    onClick={() => void handleCreate(selectedSolution)}
                    className="inline-flex h-9 items-center gap-2 rounded-md bg-[hsl(var(--primary))] px-3 text-sm font-medium text-[hsl(var(--primary-foreground))] hover:opacity-90 disabled:cursor-wait disabled:opacity-70"
                  >
                    {creatingSolutionId === selectedSolution.id ? (
                      <Loader2 size={16} className="animate-spin" />
                    ) : (
                      <Plus size={16} />
                    )}
                    新建对话
                  </button>
                  {roleMenu && roleMenu.solution.id === selectedSolution.id ? (
                    <div
                      role="menu"
                      className="absolute right-0 top-[calc(100%+8px)] z-20 w-48 overflow-hidden rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 text-sm shadow-[var(--swf-shadow-overlay)]"
                    >
                      {roleMenu.roles.map((role) => (
                        <button
                          key={role.id}
                          type="button"
                          role="menuitem"
                          onClick={() => void createSolutionSession(selectedSolution, role.id)}
                          className="flex w-full flex-col px-3 py-2 text-left hover:bg-[hsl(var(--accent))]"
                        >
                          <span className="font-medium">{role.name}</span>
                          {role.description ? (
                            <span className="mt-0.5 line-clamp-1 text-xs text-[hsl(var(--muted-foreground))]">
                              {role.description}
                            </span>
                          ) : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                <div className="mb-3 flex items-center gap-2 text-xs font-medium text-[hsl(var(--muted-foreground))]">
                  <MessageSquare size={14} />
                  历史对话
                  <span className="rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px]">
                    {solutionSessions.length}
                  </span>
                </div>
                {solutionSessions.length > 0 ? (
                  <div className="grid gap-2">
                    {solutionSessions.map((session) => (
                      <SessionRow
                        key={session.id}
                        session={session}
                        solution={selectedSolution}
                        onOpen={() => openSession(selectedSolution, session)}
                        onRename={(nextName) => {
                          queryClient.setQueryData<SessionInfo[]>(
                            ["solutions", "sessions", selectedSolution.id],
                            (current) =>
                              current?.map((item) =>
                                item.id === session.id ? { ...item, intent: nextName } : item,
                              ) ?? current,
                          )
                        }}
                        onDelete={async (deleteWorkspace) => {
                          await useSessionStore
                            .getState()
                            .deleteSession(session.id, { deleteWorkspace })
                          await queryClient.invalidateQueries({
                            queryKey: ["solutions", "sessions", selectedSolution.id],
                          })
                        }}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="flex h-full min-h-64 items-center justify-center rounded-md border border-dashed border-[hsl(var(--border))] text-center">
                    <div>
                      <MessageSquare
                        size={22}
                        className="mx-auto mb-2 text-[hsl(var(--muted-foreground))]"
                      />
                      <div className="text-sm font-medium">还没有历史对话</div>
                      <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                        点击右上角新建对话开始
                      </p>
                    </div>
                  </div>
                )}
              </div>
            </section>
          </section>
        ) : (
          <CenteredState text="暂无可用场景" />
        )}
      </div>
    </main>
  )
}

function SolutionNavItem({
  solution,
  active,
  sessionCount,
  onSelect,
}: {
  solution: Solution
  active: boolean
  sessionCount?: number
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        "mb-1 flex w-full items-start justify-between gap-3 rounded-md px-3 py-2.5 text-left transition-colors",
        active
          ? "bg-[hsl(var(--background))]"
          : "hover:bg-[hsl(var(--background)/0.72)]",
      )}
    >
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{solution.name}</span>
          <SolutionSourceBadge source={solution.source} compact />
        </span>
        {solution.description ? (
          <span className="mt-1 block line-clamp-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
            {solution.description}
          </span>
        ) : null}
      </span>
      {typeof sessionCount === "number" && sessionCount > 0 ? (
        <span className="mt-0.5 rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
          {sessionCount}
        </span>
      ) : null}
    </button>
  )
}

function SolutionSourceBadge({
  source,
  compact = false,
}: {
  source?: Solution["source"]
  compact?: boolean
}) {
  const isPersonal = source === "personal"
  return (
    <span
      className={cn(
        "shrink-0 rounded-full border font-medium",
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-xs",
        isPersonal
          ? "border-[hsl(var(--primary)/0.35)] bg-[hsl(var(--primary)/0.08)] text-[hsl(var(--primary))]"
          : "border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.55)] text-[hsl(var(--muted-foreground))]",
      )}
    >
      {isPersonal ? "个人" : "内置"}
    </span>
  )
}

function SessionRow({
  session,
  solution,
  onOpen,
  onRename,
  onDelete,
}: {
  session: SessionInfo
  solution: Solution
  onOpen: () => void
  onRename: (nextName: string) => void
  onDelete: (deleteWorkspace: boolean) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(session.intent || solution.name)
  const [saving, setSaving] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleteWorkspace, setDeleteWorkspace] = useState(false)
  const roleName =
    solution.roles?.find((role) => role.id === session.biz_role_id)?.name ??
    (session.biz_role_id && session.biz_role_id !== "default" ? session.biz_role_id : null)

  useEffect(() => {
    if (!editing) {
      setDraft(session.intent || solution.name)
    }
  }, [editing, session.intent, solution.name])

  const submitRename = async () => {
    const nextName = draft.trim()
    if (!nextName || nextName === (session.intent || "")) {
      setEditing(false)
      setDraft(session.intent || solution.name)
      return
    }
    setSaving(true)
    try {
      const updated = await sessionsApi.updateSession(session.id, { intent: nextName })
      onRename(updated.intent)
      setEditing(false)
    } finally {
      setSaving(false)
    }
  }

  const submitDelete = async () => {
    if (deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      await onDelete(deleteWorkspace)
      setDeleteOpen(false)
    } catch (error) {
      const message = error instanceof Error ? error.message : "请稍后再试"
      setDeleteError(`删除失败：${message}`)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="group flex w-full items-center justify-between gap-3 rounded-md border border-[hsl(var(--border))] px-3 py-3 text-left transition-colors hover:border-[hsl(var(--ring))] hover:bg-[hsl(var(--accent))]">
      <div className="min-w-0 flex-1">
        {editing ? (
          <form
            className="flex items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              void submitRename()
            }}
          >
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault()
                  setEditing(false)
                  setDraft(session.intent || solution.name)
                }
              }}
              disabled={saving}
              className="h-7 min-w-0 flex-1 rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 text-sm font-medium outline-none focus:border-[hsl(var(--ring))]"
            />
            <button
              type="submit"
              disabled={saving || !draft.trim()}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
              title="保存名称"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setEditing(false)
                setDraft(session.intent || solution.name)
              }}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))] disabled:cursor-not-allowed disabled:opacity-50"
              title="取消"
            >
              <X size={14} />
            </button>
          </form>
        ) : (
          <button type="button" onClick={onOpen} className="block w-full min-w-0 text-left">
            <span className="flex items-center gap-2">
              <span className="truncate text-sm font-medium">{session.intent || solution.name}</span>
              {roleName ? (
                <span className="shrink-0 rounded-full bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                  {roleName}
                </span>
              ) : null}
            </span>
          </button>
        )}
        <span className="mt-1 flex items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
          <Clock3 size={12} />
          {formatSessionTime(session.updated_at)}
        </span>
      </div>
      {editing ? null : (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))] group-hover:opacity-100 group-focus-within:opacity-100"
            title="重命名"
          >
            <SquarePen size={14} />
          </button>
          <Popover
            open={deleteOpen}
            onOpenChange={(nextOpen) => {
              if (!nextOpen) {
                setDeleteError(null)
              }
              setDeleteOpen(nextOpen)
            }}
          >
            <PopoverTrigger asChild>
              <button
                type="button"
                onClick={(event) => event.stopPropagation()}
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] opacity-0 transition-opacity hover:bg-[hsl(var(--destructive)/0.1)] hover:text-[hsl(var(--destructive))] group-hover:opacity-100 group-focus-within:opacity-100"
                title="删除对话"
                aria-label="删除对话"
              >
                <Trash2 size={14} />
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={6} className="w-64 gap-3">
              <div className="flex flex-col gap-1">
                <div className="text-sm font-medium text-[hsl(var(--foreground))]">
                  确定要删除这个对话吗？
                </div>
                <p className="text-xs text-[hsl(var(--muted-foreground))]">
                  删除后这个对话和它的所有内容都会消失，无法恢复。
                </p>
              </div>
              {isDefaultSessionWorkspace(session) ? (
                <label className="flex items-start gap-2 rounded-md bg-[hsl(var(--muted))] p-2 text-xs text-[hsl(var(--foreground))]">
                  <input
                    type="checkbox"
                    checked={deleteWorkspace}
                    onChange={(event) => setDeleteWorkspace(event.target.checked)}
                    className="mt-0.5"
                  />
                  <span>{session.chat_group_id ? "同时删除工作文件；如果使用分组共享目录，其他会话也会失去这些文件" : "同时删除这个会话在“智能助手工作空间”中的文件"}</span>
                </label>
              ) : null}
              {deleteError ? (
                <p className="text-xs text-[hsl(var(--destructive))]">{deleteError}</p>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDeleteOpen(false)}
                  disabled={deleting}
                  className="rounded-md border border-[hsl(var(--border))] px-2.5 py-1 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void submitDelete()}
                  disabled={deleting}
                  className="flex items-center gap-1 rounded-md bg-[hsl(var(--destructive))] px-2.5 py-1 text-xs font-medium text-[hsl(var(--destructive-foreground))] transition-colors hover:opacity-90 disabled:opacity-50"
                >
                  {deleting ? <Loader2 size={12} className="animate-spin" /> : null}
                  删除
                </button>
              </div>
            </PopoverContent>
          </Popover>
          <button
            type="button"
            onClick={onOpen}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background))] hover:text-[hsl(var(--foreground))]"
            title="打开对话"
          >
            <ChevronRight
              size={16}
              className="transition-transform group-hover:translate-x-0.5"
            />
          </button>
        </div>
      )}
    </div>
  )
}

function CenteredState({ icon, text }: { icon?: React.ReactNode; text: string }) {
  return (
    <div className="flex min-h-64 items-center justify-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
      {icon}
      {text}
    </div>
  )
}

function formatSessionTime(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date)
}

async function loadAllSolutionSessions(solutionId: string): Promise<SessionInfo[]> {
  const sessions: SessionInfo[] = []
  let offset = 0
  const limit = 100
  while (true) {
    const page = await sessionsApi.listSessionsPaginated({
      limit,
      offset,
      solution_id: solutionId,
    })
    sessions.push(...page.items)
    if (sessions.length >= page.total || page.items.length === 0) {
      return sessions
    }
    offset += page.items.length
  }
}
