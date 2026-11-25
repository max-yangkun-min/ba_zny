import {
  deleteSessionEverywhere,
  LayoutType,
  registerCreatedSession,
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
import { useEffect, useMemo, useState } from "react"
import { Link, useLocation } from "wouter"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@blade-hq/ui/composites/dropdown-menu"
import { Popover, PopoverContent, PopoverTrigger } from "@blade-hq/ui/composites/popover"
import { queryKeys } from "@/lib/query-keys"
import { cn } from "@/lib/utils"
import { isDefaultSessionWorkspace } from "@/components/session/session-utils"
import { solutionRouteSegment } from "@/lib/solution-route"
import { useAgentAppearance } from "@/agent/api/public-config"
import { getSceneSessionTitle, SKILL_EDITOR_SOLUTION_ID } from "@/lib/app-scene"

export function SolutionsPage() {
  const { skillEditorTitle } = useAgentAppearance()
  const [, navigate] = useLocation()
  const queryClient = useQueryClient()
  const setActiveSession = useSessionStore((state) => state.setActiveSession)
  const [selectedSolutionId, setSelectedSolutionId] = useState<string | null>(null)
  const [creatingSolutionId, setCreatingSolutionId] = useState<string | null>(null)
  const [roleMenu, setRoleMenu] = useState<{ solution: Solution; roles: BizRole[] } | null>(null)
  const { data: solutions = [], isLoading, error } = useQuery({
    queryKey: queryKeys.solutions.listPage,
    queryFn: () => solutionsApi.fetchSolutions(),
  })

  useEffect(() => {
    if (selectedSolutionId || solutions.length === 0) return
    setSelectedSolutionId(solutions[0]?.id ?? null)
  }, [selectedSolutionId, solutions])

  const selectedSolution =
    solutions.find((solution) => solution.id === selectedSolutionId) ?? solutions[0] ?? null
  const displayName = (solution: Solution) =>
    solution.source === "builtin" && solution.id === SKILL_EDITOR_SOLUTION_ID ? skillEditorTitle : solution.name
  const sessionsQuery = useQuery({
    queryKey: queryKeys.solutions.sessions(selectedSolution?.id ?? null),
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.solutions.sessions(solution.id) })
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
    <main className="min-h-screen bg-background px-6 py-7 text-foreground">
      <div className="mx-auto flex h-[calc(100vh-3.5rem)] w-full max-w-6xl flex-col gap-5">
        <header className="flex shrink-0 items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <Link
              href="/chat"
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border text-muted-foreground hover:bg-accent hover:text-foreground"
              title="返回"
            >
              <ArrowLeft size={16} />
            </Link>
            <div className="min-w-0">
              <h1 className="text-lg font-semibold">更多场景</h1>
              <p className="mt-1 text-xs text-muted-foreground">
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
          <section className="grid min-h-0 flex-1 grid-cols-[320px_minmax(0,1fr)] overflow-hidden rounded-lg border border-border bg-card">
            <aside className="flex min-h-0 flex-col border-r border-border bg-muted/25">
              <div className="shrink-0 border-b border-border px-4 py-3">
                <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                  场景
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                {solutions.map((solution) => (
                  <SolutionNavItem
                    key={solution.id}
                    solution={solution}
                    name={displayName(solution)}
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
              <div className="flex shrink-0 items-start justify-between gap-4 border-b border-border px-5 py-4">
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <h2 className="truncate text-base font-semibold">{displayName(selectedSolution)}</h2>
                    <SolutionSourceBadge source={selectedSolution.source} />
                  </div>
                  {selectedSolution.description ? (
                    <p className="mt-1 line-clamp-2 text-sm text-muted-foreground">
                      {selectedSolution.description}
                    </p>
                  ) : null}
                </div>
                {/* 新建对话：有多个可选角色时先弹出角色菜单，否则直接创建。
                    角色要先拉取才知道，所以菜单开合由 onOpenChange 驱动，而不是 Radix 自己切换。 */}
                <DropdownMenu
                  open={roleMenu?.solution.id === selectedSolution.id}
                  onOpenChange={(nextOpen) => {
                    if (nextOpen) {
                      void handleCreate(selectedSolution)
                    } else {
                      setRoleMenu(null)
                    }
                  }}
                >
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      disabled={creatingSolutionId === selectedSolution.id}
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => void handleCreate(selectedSolution)}
                      className="inline-flex h-9 shrink-0 items-center gap-2 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:cursor-wait disabled:opacity-70"
                    >
                      {creatingSolutionId === selectedSolution.id ? (
                        <Loader2 size={16} className="animate-spin" />
                      ) : (
                        <Plus size={16} />
                      )}
                      新建对话
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    sideOffset={8}
                    className="w-48 rounded-md border border-border p-0 py-1 text-sm shadow-[var(--swf-shadow-overlay)] ring-0"
                  >
                    {(roleMenu?.roles ?? []).map((role) => (
                      <DropdownMenuItem
                        key={role.id}
                        onSelect={() => void createSolutionSession(selectedSolution, role.id)}
                        className="flex w-full cursor-pointer flex-col items-start gap-0 rounded-none px-3 py-2 text-left focus:bg-accent"
                      >
                        <span className="font-medium">{role.name}</span>
                        {role.description ? (
                          <span className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">
                            {role.description}
                          </span>
                        ) : null}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
                <div className="mb-3 flex items-center gap-2 text-xs font-medium text-muted-foreground">
                  <MessageSquare size={14} />
                  历史对话
                  <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px]">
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
                        solutionName={displayName(selectedSolution)}
                        onOpen={() => openSession(selectedSolution, session)}
                        onRename={(nextName) => {
                          queryClient.setQueryData<SessionInfo[]>(
                            queryKeys.solutions.sessions(selectedSolution.id),
                            (current) =>
                              current?.map((item) =>
                                item.id === session.id ? { ...item, intent: nextName } : item,
                              ) ?? current,
                          )
                        }}
                        onDelete={async (deleteWorkspace) => {
                          await deleteSessionEverywhere(session.id, { deleteWorkspace })
                          if (useSessionStore.getState().activeSessionId === session.id) {
                            useSessionStore.getState().clearActiveSession()
                          }
                          await queryClient.invalidateQueries({
                            queryKey: queryKeys.solutions.sessions(selectedSolution.id),
                          })
                        }}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="flex h-full min-h-64 items-center justify-center rounded-md border border-dashed border-border text-center">
                    <div>
                      <MessageSquare
                        size={22}
                        className="mx-auto mb-2 text-muted-foreground"
                      />
                      <div className="text-sm font-medium">还没有历史对话</div>
                      <p className="mt-1 text-xs text-muted-foreground">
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
  name,
  active,
  sessionCount,
  onSelect,
}: {
  solution: Solution
  name: string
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
          ? "bg-background"
          : "hover:bg-background/72",
      )}
    >
      <span className="min-w-0">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{name}</span>
          <SolutionSourceBadge source={solution.source} compact />
        </span>
        {solution.description ? (
          <span className="mt-1 block line-clamp-2 text-xs leading-5 text-muted-foreground">
            {solution.description}
          </span>
        ) : null}
      </span>
      {typeof sessionCount === "number" && sessionCount > 0 ? (
        <span className="mt-0.5 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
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
          ? "border-primary/35 bg-primary/8 text-primary"
          : "border-border bg-muted/55 text-muted-foreground",
      )}
    >
      {isPersonal ? "个人" : "内置"}
    </span>
  )
}

function SessionRow({
  session,
  solution,
  solutionName,
  onOpen,
  onRename,
  onDelete,
}: {
  session: SessionInfo
  solution: Solution
  solutionName: string
  onOpen: () => void
  onRename: (nextName: string) => void
  onDelete: (deleteWorkspace: boolean) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const editableTitle = session.intent || solutionName
  const [draft, setDraft] = useState(editableTitle)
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
      setDraft(editableTitle)
    }
  }, [editableTitle, editing])

  const submitRename = async () => {
    const nextName = draft.trim()
    if (!nextName || nextName === (session.intent || "")) {
      setEditing(false)
      setDraft(editableTitle)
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
    <div className="group flex w-full items-center justify-between gap-3 rounded-md border border-border px-3 py-3 text-left transition-colors hover:border-ring hover:bg-accent">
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
                  setDraft(editableTitle)
                }
              }}
              disabled={saving}
              className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-sm font-medium outline-none focus:border-ring"
            />
            <button
              type="submit"
              disabled={saving || !draft.trim()}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              title="保存名称"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setEditing(false)
                setDraft(editableTitle)
              }}
              className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              title="取消"
            >
              <X size={14} />
            </button>
          </form>
        ) : (
          <button type="button" onClick={onOpen} className="block w-full min-w-0 text-left">
            <span className="flex items-center gap-2">
              <span className="truncate text-sm font-medium">
                {getSceneSessionTitle(solution.source === "builtin" ? solution.id : null, session.intent, solutionName) || solutionName}
              </span>
              {roleName ? (
                <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                  {roleName}
                </span>
              ) : null}
            </span>
          </button>
        )}
        <span className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
          <Clock3 size={12} />
          {formatSessionTime(session.updated_at)}
        </span>
      </div>
      {editing ? null : (
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100 group-focus-within:opacity-100"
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
                className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground opacity-0 [@media(hover:none)]:opacity-100 transition-opacity hover:bg-destructive/10 hover:text-destructive group-hover:opacity-100 group-focus-within:opacity-100"
                title="删除对话"
                aria-label="删除对话"
              >
                <Trash2 size={14} />
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={6} className="w-64 gap-3">
              <div className="flex flex-col gap-1">
                <div className="text-sm font-medium text-foreground">
                  确定要删除这个对话吗？
                </div>
                <p className="text-xs text-muted-foreground">
                  删除后这个对话和它的所有内容都会消失，无法恢复。
                </p>
              </div>
              {isDefaultSessionWorkspace(session) ? (
                <label className="flex items-start gap-2 rounded-md bg-muted p-2 text-xs text-foreground">
                  <input
                    type="checkbox"
                    checked={deleteWorkspace}
                    onChange={(event) => setDeleteWorkspace(event.target.checked)}
                    className="mt-0.5"
                  />
                  <span>{session.chat_group_id ? "同时删除工作文件；如果使用此工作空间的私人工作目录，你的其他会话也会失去这些文件" : "同时删除这个会话在“智能助手工作空间”中的文件"}</span>
                </label>
              ) : null}
              {deleteError ? (
                <p className="text-xs text-destructive">{deleteError}</p>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setDeleteOpen(false)}
                  disabled={deleting}
                  className="rounded-md border border-border px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent disabled:opacity-50"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void submitDelete()}
                  disabled={deleting}
                  className="flex items-center gap-1 rounded-md bg-destructive px-2.5 py-1 text-xs font-medium text-destructive-foreground transition-colors hover:opacity-90 disabled:opacity-50"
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
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-background hover:text-foreground"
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
    <div className="flex min-h-64 items-center justify-center gap-2 text-sm text-muted-foreground">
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
