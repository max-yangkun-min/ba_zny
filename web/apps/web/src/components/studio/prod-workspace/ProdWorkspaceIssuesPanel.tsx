import type {
  IssuePriority,
  SessionExtraInfo,
  IssueStatus,
  WorkspaceIssue,
  WorkspaceIssueTaskRun,
  WorkspaceIssueTimelineEntry,
  WorkspaceIssueUsageSummary,
  WorkspaceMember,
} from "@blade-hq/agent-kit/react"
import { prodSolutionApi, sessionsApi } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bot,
  BriefcaseBusiness,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleDot,
  CircleDotDashed,
  Columns3,
  Filter,
  Globe2,
  List,
  MoreHorizontal,
  Paperclip,
  PlayCircle,
  Plus,
  Search,
  SlidersHorizontal,
  SmilePlus,
  Tag,
  UserPen,
  UserRound,
  UsersRound,
  Wifi,
  X,
} from "lucide-react"
import type { ReactNode } from "react"
import { useEffect, useMemo, useRef, useState } from "react"

const BOARD_STATUSES: IssueStatus[] = [
  "backlog",
  "todo",
  "in_progress",
  "in_review",
  "done",
  "blocked",
]

const STATUS_LABEL: Record<IssueStatus, string> = {
  backlog: "待规划",
  todo: "待办",
  in_progress: "进行中",
  in_review: "待确认",
  done: "已完成",
  blocked: "已阻塞",
  cancelled: "已取消",
}

const PRIORITY_LABEL: Record<IssuePriority, string> = {
  urgent: "紧急",
  high: "高",
  medium: "中",
  low: "低",
  none: "无优先级",
}

const PRIORITY_CLASS: Record<IssuePriority, string> = {
  urgent: "bg-red-500/10 text-red-600",
  high: "bg-amber-500/10 text-amber-600",
  medium: "bg-amber-500/10 text-amber-600",
  low: "bg-sky-500/10 text-sky-600",
  none: "bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]",
}

const PRIORITY_ICON_CLASS: Record<IssuePriority, string> = {
  urgent: "text-red-600",
  high: "text-amber-500",
  medium: "text-amber-400",
  low: "text-sky-400",
  none: "text-[hsl(var(--muted-foreground))]",
}

const STATUS_ICON_CLASS: Record<IssueStatus, string> = {
  backlog: "text-[hsl(var(--muted-foreground))]",
  todo: "text-[hsl(var(--muted-foreground))]",
  in_progress: "text-amber-500",
  in_review: "text-emerald-500",
  done: "text-sky-500",
  blocked: "text-red-500",
  cancelled: "text-[hsl(var(--muted-foreground))]",
}

const STATUS_COLUMN_CLASS: Record<IssueStatus, string> = {
  backlog: "bg-[hsl(var(--muted)/0.4)]",
  todo: "bg-[hsl(var(--muted)/0.4)]",
  in_progress: "bg-amber-500/5",
  in_review: "bg-emerald-500/5",
  done: "bg-sky-500/5",
  blocked: "bg-red-500/5",
  cancelled: "bg-[hsl(var(--muted)/0.4)]",
}

type ViewMode = "board" | "list"
type SortBy = "position" | "priority" | "updated_at" | "created_at" | "title"
type SortDirection = "asc" | "desc"
type AssigneeScope = "all" | "member" | "agent"
type CardPropertyKey = "priority" | "description" | "assignee"

const CARD_PROPERTY_LABEL: Record<CardPropertyKey, string> = {
  priority: "优先级",
  description: "描述",
  assignee: "负责人",
}

interface ActorProfile {
  id: string
  type: string
  name: string
  subtitle?: string
  description?: string
  avatarUrl?: string | null
  role?: string
  status?: string
  ownerName?: string
  runtimeId?: string
}

export function ProdWorkspaceIssuesPanel({
  workspaceId,
  workspaceLabel,
  selectedIssueId,
  detailOnly = false,
  onSelectIssue,
  onCloseIssue,
  onCreateIssue,
}: {
  workspaceId: string
  workspaceLabel?: string
  selectedIssueId?: string
  detailOnly?: boolean
  onSelectIssue: (issueId: string) => void
  onCloseIssue: () => void
  onCreateIssue: () => void
}) {
  const [viewMode, setViewMode] = useState<ViewMode>("board")
  const [query, setQuery] = useState("")
  const [priority, setPriority] = useState<IssuePriority | "all">("all")
  const [statusFilters, setStatusFilters] = useState<IssueStatus[]>([])
  const [assigneeScope, setAssigneeScope] = useState<AssigneeScope>("all")
  const [sortBy, setSortBy] = useState<SortBy>("position")
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc")
  const [cardProperties, setCardProperties] = useState<Record<CardPropertyKey, boolean>>({
    priority: true,
    description: true,
    assignee: true,
  })
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [displayOpen, setDisplayOpen] = useState(false)
  const [filterPanel, setFilterPanel] = useState<"status" | "priority" | null>("priority")
  const [openPriorityIssueId, setOpenPriorityIssueId] = useState<string | null>(null)
  const toolbarMenuRef = useRef<HTMLDivElement | null>(null)
  const membersQuery = useQuery({
    queryKey: ["prod-workspace-members", workspaceId],
    enabled: !!workspaceId,
    queryFn: () => prodSolutionApi.listWorkspaceMembers(workspaceId),
  })
  const agentsQuery = useQuery({
    queryKey: ["prod-workspace-actors-agents", workspaceId],
    enabled: !!workspaceId,
    queryFn: () => prodSolutionApi.listWorkspaceAgents(workspaceId),
  })

  const issueQueries = useQuery({
    queryKey: ["prod-workspace-issues", "bucketed", workspaceId],
    enabled: !!workspaceId,
    refetchInterval: 8000,
    refetchIntervalInBackground: false,
    queryFn: async () => {
      const entries = await Promise.all(
        BOARD_STATUSES.map(async (status) => {
          const payload = await prodSolutionApi.queryWorkspaceIssues(workspaceId, {
            status,
            limit: 50,
            offset: 0,
          })
          return [status, payload] as const
        }),
      )
      return entries
    },
  })
  const queryClient = useQueryClient()
  const updateIssueMutation = useMutation({
    mutationFn: ({ id, updates }: { id: string; updates: Partial<WorkspaceIssue> }) =>
      prodSolutionApi.updateWorkspaceIssue(workspaceId, id, updates),
    onSuccess: (issue, variables) => {
      queryClient.setQueryData(["prod-workspace-issue", workspaceId, variables.id], issue)
      queryClient.invalidateQueries({ queryKey: ["prod-workspace-issues", "bucketed", workspaceId] })
    },
  })

  const allIssues = useMemo(
    () => issueQueries.data?.flatMap(([, payload]) => payload.issues) ?? [],
    [issueQueries.data],
  )

  const filteredIssues = useMemo(() => {
    const text = query.trim().toLowerCase()
    return sortIssues(allIssues.filter((issue) => {
      if (statusFilters.length > 0 && !statusFilters.includes(normalizeStatus(issue.status))) {
        return false
      }
      if (assigneeScope !== "all") {
        const assigneeType = String(issue.assignee_type ?? "").trim()
        const assigneeId = String(issue.assignee_id ?? "").trim()
        if (assigneeType !== assigneeScope || !assigneeId) return false
      }
      if (priority !== "all" && normalizePriority(issue.priority) !== priority) return false
      if (!text) return true
      return [issue.title, issue.identifier, issue.description]
        .filter(Boolean)
        .some((item) => String(item).toLowerCase().includes(text))
    }), sortBy, sortDirection)
  }, [allIssues, assigneeScope, priority, query, sortBy, sortDirection, statusFilters])

  const issueCounts = useMemo(() => countIssues(allIssues), [allIssues])
  useEffect(() => {
    if (!filtersOpen && !displayOpen) return
    const closeToolbarMenusOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (!toolbarMenuRef.current?.contains(target)) {
        setFiltersOpen(false)
        setDisplayOpen(false)
      }
    }
    document.addEventListener("pointerdown", closeToolbarMenusOnOutsidePointer)
    return () => {
      document.removeEventListener("pointerdown", closeToolbarMenusOnOutsidePointer)
    }
  }, [displayOpen, filtersOpen])
  const visibleStatuses = statusFilters.length > 0 ? BOARD_STATUSES.filter((status) => statusFilters.includes(status)) : BOARD_STATUSES

  const issuesByStatus = useMemo(() => {
    const map = new Map<IssueStatus, WorkspaceIssue[]>()
    for (const status of BOARD_STATUSES) map.set(status, [])
    for (const issue of filteredIssues) {
      const status = normalizeStatus(issue.status)
      if (!BOARD_STATUSES.includes(status)) continue
      map.get(status)?.push(issue)
    }
    return map
  }, [filteredIssues])
  const filteredTotalsByStatus = useMemo(() => {
    const map = new Map<IssueStatus, number>()
    for (const status of BOARD_STATUSES) {
      map.set(status, issuesByStatus.get(status)?.length ?? 0)
    }
    return map
  }, [issuesByStatus])

  const selectedIssue =
    selectedIssueId != null ? allIssues.find((issue) => issue.id === selectedIssueId) : null
  const actorProfiles = useMemo(
    () => buildActorProfiles(membersQuery.data ?? [], agentsQuery.data ?? []),
    [membersQuery.data, agentsQuery.data],
  )

  if (detailOnly && selectedIssueId) {
    return (
      <div className="flex min-h-0 flex-1 overflow-hidden bg-[hsl(var(--background))]">
        <IssueDetailPane
          workspaceId={workspaceId}
          workspaceLabel={workspaceLabel}
          issueId={selectedIssueId}
          fallbackIssue={selectedIssue ?? undefined}
          onClose={onCloseIssue}
          fullWidth
          actorProfiles={actorProfiles}
        />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden bg-[hsl(var(--background))]">
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[hsl(var(--border))] px-4">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.5)] text-xs font-semibold text-[hsl(var(--muted-foreground))]">
              {(workspaceLabel || "W").slice(0, 1).toUpperCase()}
            </span>
            <span className="truncate text-sm text-[hsl(var(--muted-foreground))]">
              {workspaceLabel || "工作区"}
            </span>
            <ChevronRight className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
            <span className="text-sm font-medium">任务</span>
          </div>
          <button
            type="button"
            className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[hsl(var(--primary))] px-3 text-xs font-medium text-[hsl(var(--primary-foreground))] shadow-sm hover:bg-[hsl(var(--primary)/0.9)]"
            onClick={onCreateIssue}
          >
            <Plus className="h-3.5 w-3.5" />
            创建工作
          </button>
        </div>
        <div className="relative flex h-11 shrink-0 items-center justify-between gap-3 px-3">
          <div ref={toolbarMenuRef} className="flex items-center gap-1">
            <button
              type="button"
              className={scopeButtonClass(assigneeScope === "all")}
              onClick={() => setAssigneeScope("all")}
            >
              全部
            </button>
            <button
              type="button"
              className={scopeButtonClass(assigneeScope === "member")}
              onClick={() => setAssigneeScope("member")}
            >
              人员
            </button>
            <button
              type="button"
              className={scopeButtonClass(assigneeScope === "agent")}
              onClick={() => setAssigneeScope("agent")}
            >
              智能体
            </button>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              className={iconButtonClass(filtersOpen || query.trim().length > 0 || priority !== "all" || statusFilters.length > 0)}
              onClick={() => {
                setFiltersOpen((open) => !open)
                setDisplayOpen(false)
              }}
              title="筛选"
            >
              <Filter className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              className={iconButtonClass(displayOpen)}
              title="显示设置"
              onClick={() => {
                setDisplayOpen((open) => !open)
                setFiltersOpen(false)
              }}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              className={iconButtonClass(viewMode === "board")}
              onClick={() => {
                setFiltersOpen(false)
                setDisplayOpen(false)
                setViewMode(viewMode === "board" ? "list" : "board")
              }}
              title={viewMode === "board" ? "看板" : "列表"}
            >
              {viewMode === "board" ? <Columns3 className="h-3.5 w-3.5" /> : <List className="h-3.5 w-3.5" />}
            </button>
          </div>
          {filtersOpen ? (
            <FilterMenu
              query={query}
              onQueryChange={setQuery}
              priority={priority}
              onPriorityChange={setPriority}
              statusFilters={statusFilters}
              onToggleStatus={(status) =>
                setStatusFilters((current) =>
                  current.includes(status)
                    ? current.filter((item) => item !== status)
                    : [...current, status],
                )
              }
              counts={issueCounts}
              activePanel={filterPanel}
              onActivePanelChange={setFilterPanel}
              onReset={() => {
                setQuery("")
                setPriority("all")
                setStatusFilters([])
              }}
            />
          ) : null}
          {displayOpen ? (
            <DisplayMenu
              viewMode={viewMode}
              sortBy={sortBy}
              sortDirection={sortDirection}
              onSortByChange={setSortBy}
              onSortDirectionChange={setSortDirection}
              cardProperties={cardProperties}
              onToggleCardProperty={(key) =>
                setCardProperties((current) => ({ ...current, [key]: !current[key] }))
              }
            />
          ) : null}
        </div>
        {issueQueries.isLoading ? (
          <IssueSkeleton viewMode={viewMode} />
        ) : issueQueries.isError ? (
          <div className="flex flex-1 items-center justify-center px-6 text-sm text-red-500">
            {issueQueries.error.message}
          </div>
        ) : filteredIssues.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 text-[hsl(var(--muted-foreground))]">
            <List className="h-10 w-10 opacity-40" />
            <p className="text-sm">暂无任务</p>
            <p className="text-xs">调整筛选条件或新建一个任务。</p>
          </div>
        ) : viewMode === "board" ? (
          <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto p-3">
            {visibleStatuses.map((status) => (
              <IssueColumn
                key={status}
                status={status}
                total={filteredTotalsByStatus.get(status) ?? 0}
                issues={issuesByStatus.get(status) ?? []}
                selectedIssueId={selectedIssueId ?? null}
                onSelectIssue={onSelectIssue}
                onCreateIssue={onCreateIssue}
                actorProfiles={actorProfiles}
                openPriorityIssueId={openPriorityIssueId}
                onOpenPriorityIssueChange={setOpenPriorityIssueId}
                onUpdatePriority={(issueId, nextPriority) =>
                  updateIssueMutation.mutate({ id: issueId, updates: { priority: nextPriority } })
                }
                cardProperties={cardProperties}
              />
            ))}
          </div>
        ) : (
          <IssueList
            issuesByStatus={issuesByStatus}
            totalsByStatus={filteredTotalsByStatus}
            selectedIssueId={selectedIssueId ?? null}
            onSelectIssue={onSelectIssue}
            actorProfiles={actorProfiles}
            visibleStatuses={visibleStatuses}
          />
        )}
      </div>
      {selectedIssueId ? (
        <IssueDetailPane
          workspaceId={workspaceId}
          workspaceLabel={workspaceLabel}
          issueId={selectedIssueId}
          fallbackIssue={selectedIssue ?? undefined}
          onClose={onCloseIssue}
          actorProfiles={actorProfiles}
        />
      ) : null}
    </div>
  )
}

function FilterMenu({
  query,
  onQueryChange,
  priority,
  onPriorityChange,
  statusFilters,
  onToggleStatus,
  counts,
  activePanel,
  onActivePanelChange,
  onReset,
}: {
  query: string
  onQueryChange: (value: string) => void
  priority: IssuePriority | "all"
  onPriorityChange: (value: IssuePriority | "all") => void
  statusFilters: IssueStatus[]
  onToggleStatus: (status: IssueStatus) => void
  counts: {
    status: Map<IssueStatus, number>
    priority: Map<IssuePriority, number>
  }
  activePanel: "status" | "priority" | null
  onActivePanelChange: (panel: "status" | "priority" | null) => void
  onReset: () => void
}) {
  return (
    <div className="absolute right-3 top-10 z-30 flex items-start">
      {activePanel ? (
        <div className="mr-[-1px] w-48 rounded-l-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1.5 shadow-xl">
          {activePanel === "priority" ? (
            <div className="space-y-0.5">
              {(["urgent", "high", "medium", "low", "none"] as IssuePriority[]).map((item) => (
                <button
                  key={item}
                  type="button"
                  className="flex h-8 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[13.2px] leading-[18px] hover:bg-[hsl(var(--accent))]"
                  onClick={() => onPriorityChange(priority === item ? "all" : item)}
                >
                  <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.3px] font-medium leading-[15px] ${PRIORITY_CLASS[item]}`}>
                    <PriorityIcon priority={item} className="h-3 w-3" />
                    {PRIORITY_LABEL[item]}
                  </span>
                  {(counts.priority.get(item) ?? 0) > 0 ? (
                    <span className="ml-auto text-[11.3px] leading-[15px] text-[hsl(var(--muted-foreground))]">
                      {counts.priority.get(item)} 个 issue
                    </span>
                  ) : null}
                  {priority === item ? <Check className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" /> : null}
                </button>
              ))}
            </div>
          ) : (
            <div className="space-y-0.5">
              {BOARD_STATUSES.map((status) => (
                <button
                  key={status}
                  type="button"
                  className="flex h-8 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[13.2px] leading-[18px] hover:bg-[hsl(var(--accent))]"
                  onClick={() => onToggleStatus(status)}
                >
                  <StatusIcon status={status} />
                  <span className="flex-1">{STATUS_LABEL[status]}</span>
                  {(counts.status.get(status) ?? 0) > 0 ? (
                    <span className="text-[11.3px] leading-[15px] text-[hsl(var(--muted-foreground))]">
                      {counts.status.get(status)} 个 issue
                    </span>
                  ) : null}
                  {statusFilters.includes(status) ? <Check className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" /> : null}
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}
      <div className="w-44 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1.5 shadow-xl">
        <div className="relative mb-1.5">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[hsl(var(--muted-foreground))]" />
          <input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="筛选任务"
            className="h-8 w-full rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] pl-7 pr-2 text-[13.2px] leading-[18px] outline-none focus:border-[hsl(var(--primary))]"
          />
        </div>
        <FilterMenuItem icon={<CircleDot className="h-3.5 w-3.5" />} label="状态" active={activePanel === "status"} onClick={() => onActivePanelChange(activePanel === "status" ? null : "status")} />
        <FilterMenuItem icon={<PriorityIcon priority="high" className="h-3.5 w-3.5 text-amber-500" />} label="优先级" active={activePanel === "priority"} onClick={() => onActivePanelChange(activePanel === "priority" ? null : "priority")} />
        <FilterMenuItem icon={<UserRound className="h-3.5 w-3.5" />} label="负责人" disabled />
        <FilterMenuItem icon={<UserPen className="h-3.5 w-3.5" />} label="创建者" disabled />
        <FilterMenuItem icon={<BriefcaseBusiness className="h-3.5 w-3.5" />} label="项目" disabled />
        <FilterMenuItem icon={<Tag className="h-3.5 w-3.5" />} label="标签" disabled />
        <button
          type="button"
          className="mt-1.5 h-8 w-full rounded-md px-1.5 text-left text-[13.2px] leading-[18px] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
          onClick={onReset}
        >
          重置筛选
        </button>
      </div>
    </div>
  )
}

function FilterMenuItem({
  icon,
  label,
  active,
  disabled,
  onClick,
}: {
  icon: ReactNode
  label: string
  active?: boolean
  disabled?: boolean
  onClick?: () => void
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      className={`flex h-8 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[13.2px] leading-[18px] disabled:opacity-45 ${
        active ? "bg-[hsl(var(--accent))]" : "hover:bg-[hsl(var(--accent))]"
      }`}
      onClick={onClick}
    >
      {icon}
      <span className="flex-1">{label}</span>
      {!disabled ? <ChevronRight className="h-3.5 w-3.5" /> : null}
    </button>
  )
}

function DisplayMenu({
  viewMode,
  sortBy,
  sortDirection,
  onSortByChange,
  onSortDirectionChange,
  cardProperties,
  onToggleCardProperty,
}: {
  viewMode: ViewMode
  sortBy: SortBy
  sortDirection: SortDirection
  onSortByChange: (value: SortBy) => void
  onSortDirectionChange: (value: SortDirection) => void
  cardProperties: Record<CardPropertyKey, boolean>
  onToggleCardProperty: (key: CardPropertyKey) => void
}) {
  const sortOptions: Array<{ value: SortBy; label: string }> = [
    { value: "position", label: "手动排序" },
    { value: "priority", label: "优先级" },
    { value: "updated_at", label: "更新时间" },
    { value: "created_at", label: "创建时间" },
    { value: "title", label: "标题" },
  ]
  const sortLabel = sortOptions.find((option) => option.value === sortBy)?.label ?? "手动排序"
  const [sortMenuOpen, setSortMenuOpen] = useState(false)
  const sortMenuRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!sortMenuOpen) return
    const closeSortMenuOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (!sortMenuRef.current?.contains(target)) {
        setSortMenuOpen(false)
      }
    }
    document.addEventListener("pointerdown", closeSortMenuOnOutsidePointer)
    return () => {
      document.removeEventListener("pointerdown", closeSortMenuOnOutsidePointer)
    }
  }, [sortMenuOpen])

  return (
    <div className="absolute right-4 top-11 z-30 w-64 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-0 shadow-xl">
      {viewMode === "board" ? (
        <div className="border-b border-[hsl(var(--border))] px-3 py-2.5">
          <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">分组</div>
          <div className="mt-2 flex h-8 items-center justify-between rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 text-xs">
            <span>状态</span>
            <ChevronDown className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
          </div>
        </div>
      ) : null}
      <div className="border-b border-[hsl(var(--border))] px-3 py-2.5">
        <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">排序</div>
        <div className="flex items-center gap-1.5">
          <div ref={sortMenuRef} className="relative mt-2 min-w-0 flex-1">
            <button
              type="button"
              className="flex h-8 w-full items-center justify-between rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 text-left text-xs"
              onClick={() => setSortMenuOpen((open) => !open)}
            >
              {sortLabel}
              <ChevronDown className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
            </button>
            {sortMenuOpen ? (
              <div className="absolute left-0 top-9 z-40 w-36 rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1 shadow-xl">
                {sortOptions.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className="flex h-8 w-full items-center justify-between rounded-md px-2 text-left text-xs hover:bg-[hsl(var(--accent))]"
                    onClick={() => {
                      onSortByChange(option.value)
                      setSortMenuOpen(false)
                    }}
                  >
                    {option.label}
                    {sortBy === option.value ? <Check className="h-3.5 w-3.5" /> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            className="mt-2 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--background))] hover:bg-[hsl(var(--accent))]"
            title={sortDirection === "asc" ? "升序" : "降序"}
            onClick={() => onSortDirectionChange(sortDirection === "asc" ? "desc" : "asc")}
          >
            {sortDirection === "asc" ? <ArrowUp className="h-3.5 w-3.5" /> : <ArrowDown className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>
      <div className="border-b border-[hsl(var(--border))] px-3 py-2.5">
        <div className="text-xs font-medium text-[hsl(var(--muted-foreground))]">卡片字段</div>
        <div className="mt-2 space-y-2">
          {(Object.keys(CARD_PROPERTY_LABEL) as CardPropertyKey[]).map((key) => (
            <label
              key={key}
              className="flex cursor-pointer items-center justify-between"
            >
              <span className="text-sm">{CARD_PROPERTY_LABEL[key]}</span>
              <span
                className={`relative inline-flex h-[14px] w-6 shrink-0 items-center rounded-full border border-transparent outline-none transition-colors ${
                  cardProperties[key]
                    ? "bg-[hsl(var(--primary))]"
                    : "bg-[hsl(var(--input))]"
                }`}
              >
                <input
                  type="checkbox"
                  checked={cardProperties[key]}
                  onChange={() => onToggleCardProperty(key)}
                  className="sr-only"
                />
                <span
                  className={`pointer-events-none block h-3 w-3 rounded-full bg-[hsl(var(--background))] shadow-sm transition-transform ${
                    cardProperties[key] ? "translate-x-[10px]" : "translate-x-0"
                  }`}
                />
              </span>
            </label>
          ))}
        </div>
      </div>
    </div>
  )
}

function PriorityPickerBadge({
  priority,
  open,
  onOpenChange,
  onSelect,
}: {
  priority: IssuePriority
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (priority: IssuePriority) => void
}) {
  const pickerRef = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    if (!open) return
    const closePickerOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (!pickerRef.current?.contains(target)) {
        onOpenChange(false)
      }
    }
    document.addEventListener("pointerdown", closePickerOnOutsidePointer)
    return () => {
      document.removeEventListener("pointerdown", closePickerOnOutsidePointer)
    }
  }, [onOpenChange, open])

  return (
    <span ref={pickerRef} className="relative inline-flex">
      <button
        type="button"
        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.3px] font-medium leading-[15px] ${PRIORITY_CLASS[priority]}`}
        onClick={(event) => {
          event.stopPropagation()
          onOpenChange(!open)
        }}
      >
        <PriorityIcon priority={priority} className="h-[11px] w-[11px]" />
        {PRIORITY_LABEL[priority]}
      </button>
      {open ? (
        <span className="absolute left-0 top-full z-40 mt-2 w-36 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1.5 shadow-xl">
          {(["urgent", "high", "medium", "low", "none"] as IssuePriority[]).map((item) => (
            <button
              key={item}
              type="button"
              className="flex h-8 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-[13.2px] leading-[18px] hover:bg-[hsl(var(--accent))]"
              onClick={(event) => {
                event.stopPropagation()
                onSelect(item)
                onOpenChange(false)
              }}
            >
              <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.3px] font-medium leading-[15px] ${PRIORITY_CLASS[item]}`}>
                <PriorityIcon priority={item} className="h-3 w-3" />
                {PRIORITY_LABEL[item]}
              </span>
              {priority === item ? <Check className="ml-auto h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" /> : null}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  )
}

function IssueColumn({
  status,
  total,
  issues,
  selectedIssueId,
  onSelectIssue,
  onCreateIssue,
  actorProfiles,
  openPriorityIssueId,
  onOpenPriorityIssueChange,
  onUpdatePriority,
  cardProperties,
}: {
  status: IssueStatus
  total: number
  issues: WorkspaceIssue[]
  selectedIssueId: string | null
  onSelectIssue: (id: string) => void
  onCreateIssue: () => void
  actorProfiles: Map<string, ActorProfile>
  openPriorityIssueId: string | null
  onOpenPriorityIssueChange: (issueId: string | null) => void
  onUpdatePriority: (issueId: string, priority: IssuePriority) => void
  cardProperties: Record<CardPropertyKey, boolean>
}) {
  return (
    <section className={`flex w-[264px] shrink-0 flex-col rounded-xl p-1.5 ${STATUS_COLUMN_CLASS[status]}`}>
      <div className="mb-1.5 flex items-center justify-between px-1.5">
        <StatusHeading status={status} count={total} />
        <div className="flex items-center gap-1">
          <button
            type="button"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background)/0.7)]"
            title="更多"
          >
            <MoreHorizontal className="h-3 w-3" />
          </button>
          <button
            type="button"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--background)/0.7)]"
            title="新建任务"
            onClick={onCreateIssue}
          >
            <Plus className="h-3 w-3" />
          </button>
        </div>
      </div>
      <div className="min-h-[200px] flex-1 space-y-1.5 overflow-visible rounded-lg p-1">
        {issues.map((issue) => (
          <IssueCard
            key={issue.id}
            issue={issue}
            selected={selectedIssueId === issue.id}
            onClick={() => issue.id && onSelectIssue(issue.id)}
            actorProfiles={actorProfiles}
            priorityMenuOpen={openPriorityIssueId === issue.id}
            onPriorityMenuOpenChange={(open) => onOpenPriorityIssueChange(open ? (issue.id ?? null) : null)}
            onUpdatePriority={(nextPriority) => {
              if (issue.id) onUpdatePriority(issue.id, nextPriority)
            }}
            cardProperties={cardProperties}
          />
        ))}
        {issues.length === 0 ? (
          <div className="py-8 text-center text-xs text-[hsl(var(--muted-foreground))]">暂无任务</div>
        ) : null}
      </div>
    </section>
  )
}

function IssueList({
  issuesByStatus,
  totalsByStatus,
  selectedIssueId,
  onSelectIssue,
  actorProfiles,
  visibleStatuses,
}: {
  issuesByStatus: Map<IssueStatus, WorkspaceIssue[]>
  totalsByStatus: Map<IssueStatus, number>
  selectedIssueId: string | null
  onSelectIssue: (id: string) => void
  actorProfiles: Map<string, ActorProfile>
  visibleStatuses: IssueStatus[]
}) {
  const [collapsed, setCollapsed] = useState<IssueStatus[]>([])
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-2">
      <div className="space-y-1">
        {visibleStatuses.map((status) => {
          const issues = issuesByStatus.get(status) ?? []
          const isCollapsed = collapsed.includes(status)
          return (
            <section key={status}>
              <button
                type="button"
                className="flex h-10 w-full items-center gap-2 rounded-lg bg-[hsl(var(--muted)/0.45)] px-3 text-left transition-colors hover:bg-[hsl(var(--accent)/0.45)]"
                onClick={() =>
                  setCollapsed((current) =>
                    current.includes(status)
                      ? current.filter((item) => item !== status)
                      : [...current, status],
                  )
                }
              >
                <ChevronDown
                  className={`h-3.5 w-3.5 text-[hsl(var(--muted-foreground))] transition-transform ${
                    isCollapsed ? "-rotate-90" : ""
                  }`}
                />
                <StatusHeading status={status} count={totalsByStatus.get(status) ?? 0} />
              </button>
              {!isCollapsed ? (
                <div className="pt-1">
                  {issues.map((issue) => (
                    <IssueRow
                      key={issue.id}
                      issue={issue}
                      selected={selectedIssueId === issue.id}
                      onClick={() => issue.id && onSelectIssue(issue.id)}
                      actorProfiles={actorProfiles}
                    />
                  ))}
                  {issues.length === 0 ? (
                    <p className="py-6 text-center text-xs text-[hsl(var(--muted-foreground))]">
                      暂无任务
                    </p>
                  ) : null}
                </div>
              ) : null}
            </section>
          )
        })}
      </div>
    </div>
  )
}

function IssueCard({
  issue,
  selected,
  onClick,
  actorProfiles,
  priorityMenuOpen,
  onPriorityMenuOpenChange,
  onUpdatePriority,
  cardProperties,
}: {
  issue: WorkspaceIssue
  selected: boolean
  onClick: () => void
  actorProfiles: Map<string, ActorProfile>
  priorityMenuOpen: boolean
  onPriorityMenuOpenChange: (open: boolean) => void
  onUpdatePriority: (priority: IssuePriority) => void
  cardProperties: Record<CardPropertyKey, boolean>
}) {
  const priority = normalizePriority(issue.priority)
  const preview = descriptionPreview(issue.description)
  return (
    <div
      className={`group w-full rounded-lg border-[0.5px] bg-[hsl(var(--card))] px-2.5 py-2.5 text-left shadow-[0_3px_6px_-2px_rgba(0,0,0,0.02),0_1px_1px_0_rgba(0,0,0,0.04)] transition-colors hover:border-[hsl(var(--accent))] hover:bg-[hsl(var(--accent))] ${
        selected ? "border-[hsl(var(--primary))]" : "border-[hsl(var(--border))]"
      }`}
    >
      <button type="button" className="block w-full text-left" onClick={onClick}>
        <p className="text-[11.3px] leading-[15px] text-[hsl(var(--muted-foreground))]">
          {issue.identifier || (issue.number ? `#${issue.number}` : issue.id)}
        </p>
        <p className="mt-0.5 line-clamp-2 text-[13.2px] font-medium leading-[18px]">{issue.title || "未命名任务"}</p>
        {cardProperties.description && preview ? (
          <p className="mt-0.5 line-clamp-1 text-[11.3px] leading-[15px] text-[hsl(var(--muted-foreground))]">{preview}</p>
        ) : null}
      </button>
      <div className="mt-2.5 flex items-center gap-1.5">
        {cardProperties.assignee && issue.assignee_id ? (
          <ActorBadge
            actorType={issue.assignee_type}
            actorId={issue.assignee_id}
            profiles={actorProfiles}
          />
        ) : cardProperties.assignee ? (
          <UnassignedBadge />
        ) : null}
        {cardProperties.priority ? (
          <PriorityPickerBadge
            priority={priority}
            open={priorityMenuOpen}
            onOpenChange={onPriorityMenuOpenChange}
            onSelect={onUpdatePriority}
          />
        ) : null}
      </div>
    </div>
  )
}

function IssueRow({
  issue,
  selected,
  onClick,
  actorProfiles,
}: {
  issue: WorkspaceIssue
  selected: boolean
  onClick: () => void
  actorProfiles: Map<string, ActorProfile>
}) {
  const priority = normalizePriority(issue.priority)
  return (
    <button
      type="button"
      className={`grid w-full grid-cols-[minmax(0,1fr)_120px_48px_96px] items-center gap-3 rounded-md px-3 py-2 text-left text-sm transition-colors hover:bg-[hsl(var(--accent)/0.45)] ${
        selected ? "bg-[hsl(var(--accent)/0.55)]" : ""
      }`}
      onClick={onClick}
    >
      <div className="min-w-0">
        <div className="truncate font-medium">{issue.title || "未命名任务"}</div>
        <div className="truncate text-xs text-[hsl(var(--muted-foreground))]">
          {issue.identifier || (issue.number ? `#${issue.number}` : issue.id)}
        </div>
      </div>
      <span className={`inline-flex w-fit items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium ${PRIORITY_CLASS[priority]}`}>
        <PriorityIcon priority={priority} className="h-3 w-3" />
        {PRIORITY_LABEL[priority]}
      </span>
      <span>{issue.assignee_id ? <ActorBadge actorType={issue.assignee_type} actorId={issue.assignee_id} profiles={actorProfiles} /> : <UnassignedBadge />}</span>
      <span className="text-xs text-[hsl(var(--muted-foreground))]">{formatDate(issue.updated_at)}</span>
    </button>
  )
}

function IssueDetailPane({
  workspaceId,
  workspaceLabel,
  issueId,
  fallbackIssue,
  onClose,
  fullWidth = false,
  actorProfiles,
}: {
  workspaceId: string
  workspaceLabel?: string
  issueId: string
  fallbackIssue?: WorkspaceIssue
  onClose: () => void
  fullWidth?: boolean
  actorProfiles: Map<string, ActorProfile>
}) {
  const queryClient = useQueryClient()
  const issueQuery = useQuery({
    queryKey: ["prod-workspace-issue", workspaceId, issueId],
    queryFn: () => prodSolutionApi.getWorkspaceIssue(workspaceId, issueId),
    initialData: fallbackIssue,
  })
  const timelineQuery = useQuery({
    queryKey: ["prod-workspace-issue-timeline", workspaceId, issueId],
    queryFn: () => prodSolutionApi.getWorkspaceIssueTimeline(workspaceId, issueId),
  })
  const tasksQuery = useQuery({
    queryKey: ["prod-workspace-issue-task-runs", workspaceId, issueId],
    queryFn: () => prodSolutionApi.getWorkspaceIssueTaskRuns(workspaceId, issueId),
  })
  const taskIds = useMemo(
    () => Array.from(new Set((tasksQuery.data ?? []).map(getTaskRunTaskId).filter(Boolean))),
    [tasksQuery.data],
  )
  const taskSessionsQuery = useQuery({
    queryKey: ["session-extra-info-by-task", taskIds],
    enabled: taskIds.length > 0,
    queryFn: async () => {
      const entries = await Promise.all(
        taskIds.map(async (taskId) => {
          const info = await sessionsApi.getSessionExtraInfoByTask(taskId)
          return [taskId, info] as const
        }),
      )
      return Object.fromEntries(entries)
    },
  })
  const usageQuery = useQuery({
    queryKey: ["prod-workspace-issue-usage", workspaceId, issueId],
    queryFn: () => prodSolutionApi.getWorkspaceIssueUsage(workspaceId, issueId),
  })
  const updateMutation = useMutation({
    mutationFn: (updates: Partial<WorkspaceIssue>) =>
      prodSolutionApi.updateWorkspaceIssue(workspaceId, issueId, updates),
    onSuccess: (issue) => {
      queryClient.setQueryData(["prod-workspace-issue", workspaceId, issueId], issue)
      queryClient.invalidateQueries({ queryKey: ["prod-workspace-issues", "bucketed", workspaceId] })
    },
  })

  const issue = issueQuery.data
  const [titleDraft, setTitleDraft] = useState(issue?.title ?? "")
  const [descriptionDraft, setDescriptionDraft] = useState(issue?.description ?? "")
  const [propertiesOpen, setPropertiesOpen] = useState(true)
  const [detailsOpen, setDetailsOpen] = useState(true)
  const [executionOpen, setExecutionOpen] = useState(true)
  const [usageOpen, setUsageOpen] = useState(true)

  useEffect(() => {
    setTitleDraft(issue?.title ?? "")
    setDescriptionDraft(issue?.description ?? "")
  }, [issue?.title, issue?.description])

  if (!issue) {
    return (
      <div className="w-full shrink-0 border-l border-[hsl(var(--border))] bg-[hsl(var(--background))] xl:w-[520px]">
        <DetailHeader onClose={onClose} title="加载任务中" workspaceLabel={workspaceLabel} />
      </div>
    )
  }

  return (
    <aside
      className={
        fullWidth
          ? "flex min-h-0 w-full flex-1 flex-col bg-[hsl(var(--background))]"
          : "fixed inset-0 z-40 flex flex-col bg-[hsl(var(--background))] xl:static xl:w-[520px] xl:shrink-0 xl:border-l xl:border-[hsl(var(--border))]"
      }
    >
      <DetailHeader
        onClose={onClose}
        title={issue.title || "未命名任务"}
        issueLabel={issue.identifier || shortId(issue.id)}
        workspaceLabel={workspaceLabel}
      />
      <div className="flex min-h-0 flex-1">
        <div className="min-w-0 flex-1 overflow-y-auto">
          <main className="mx-auto w-full max-w-4xl px-8 py-8">
            <input
              value={titleDraft}
              onChange={(event) => setTitleDraft(event.target.value)}
              onBlur={() => {
                if (titleDraft.trim() && titleDraft.trim() !== issue.title) {
                  updateMutation.mutate({ title: titleDraft.trim() })
                }
              }}
              className="w-full bg-transparent text-2xl font-bold leading-snug tracking-tight outline-none"
            />
            <div className="relative mt-5 rounded-lg">
              <textarea
                value={descriptionDraft ?? ""}
                onChange={(event) => setDescriptionDraft(event.target.value)}
                onBlur={() => {
                  const next = descriptionDraft?.trim() ? descriptionDraft : null
                  if (next !== (issue.description ?? null)) {
                    updateMutation.mutate({ description: next })
                  }
                }}
                placeholder="添加描述..."
                className="min-h-28 w-full resize-y border-0 bg-transparent text-sm leading-relaxed outline-none placeholder:text-[hsl(var(--muted-foreground))]"
              />
              <div className="mt-3 flex items-center gap-1">
                <button
                  type="button"
                  className="inline-flex h-7 w-7 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  title="添加表情"
                >
                  <SmilePlus className="h-3.5 w-3.5" />
                </button>
                <label
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  title="添加附件"
                >
                  <Paperclip className="h-3.5 w-3.5" />
                  <input type="file" className="sr-only" />
                </label>
              </div>
            </div>
            <div className="my-8 border-t border-[hsl(var(--border))]" />
            <TimelineSection
              loading={timelineQuery.isLoading}
              entries={timelineQuery.data ?? []}
              error={timelineQuery.error instanceof Error ? timelineQuery.error.message : null}
              actorProfiles={actorProfiles}
            />
          </main>
        </div>
        <aside className={fullWidth ? "w-80 shrink-0 overflow-y-auto border-l border-[hsl(var(--border))] bg-[hsl(var(--background))]" : "hidden"}>
          <div className="space-y-5 p-4">
            <DetailSideSection title="属性" open={propertiesOpen} onOpenChange={setPropertiesOpen}>
              <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 pl-2">
                <DetailPropRow label="状态">
                  <StatusBadge status={normalizeStatus(issue.status)} />
                </DetailPropRow>
                <DetailPropRow label="负责人">
                  {issue.assignee_id ? <ActorInline actorType={issue.assignee_type} actorId={issue.assignee_id} profiles={actorProfiles} /> : <UnassignedInline />}
                </DetailPropRow>
                <DetailPropRow label="项目">
                  <span className="text-[hsl(var(--muted-foreground))]">{issue.project_id ? shortId(issue.project_id) : "-"}</span>
                </DetailPropRow>
                <DetailPropRow label="优先级">
                  <PriorityBadge priority={normalizePriority(issue.priority)} />
                </DetailPropRow>
              </div>
            </DetailSideSection>
            <DetailSideSection title="详情" open={detailsOpen} onOpenChange={setDetailsOpen}>
              <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 pl-2">
                <DetailPropRow label="创建人">
                  {issue.creator_id ? <ActorInline actorType={issue.creator_type} actorId={issue.creator_id} profiles={actorProfiles} /> : <span className="text-[hsl(var(--muted-foreground))]">-</span>}
                </DetailPropRow>
                <DetailPropRow label="创建">
                  <span className="text-[hsl(var(--muted-foreground))]">{formatDate(issue.created_at)}</span>
                </DetailPropRow>
                <DetailPropRow label="更新">
                  <span className="text-[hsl(var(--muted-foreground))]">{formatDate(issue.updated_at)}</span>
                </DetailPropRow>
              </div>
            </DetailSideSection>
            <DetailSideSection title="执行记录" open={executionOpen} onOpenChange={setExecutionOpen}>
              <ExecutionLog
                compact
                loading={tasksQuery.isLoading}
                tasks={tasksQuery.data ?? []}
                error={tasksQuery.error instanceof Error ? tasksQuery.error.message : null}
                taskSessionLinks={taskSessionsQuery.data ?? {}}
              />
            </DetailSideSection>
            {usageHasData(usageQuery.data) ? (
              <DetailSideSection title="用量" open={usageOpen} onOpenChange={setUsageOpen}>
                <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 pl-2">
                  <DetailPropRow label="总计">
                    <span className="text-[hsl(var(--muted-foreground))]">{formatUsage(usageQuery.data)}</span>
                  </DetailPropRow>
                </div>
              </DetailSideSection>
            ) : null}
          </div>
        </aside>
      </div>
    </aside>
  )
}

function DetailHeader({
  title,
  issueLabel,
  workspaceLabel,
  onClose,
}: {
  title: string
  issueLabel?: string
  workspaceLabel?: string
  onClose: () => void
}) {
  return (
    <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[hsl(var(--border))] bg-[hsl(var(--background))] px-4 text-sm">
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <button
          type="button"
          onClick={onClose}
          className="mr-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
          title="返回任务列表"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        {workspaceLabel ? (
          <>
            <span className="shrink-0 text-[hsl(var(--muted-foreground))]">{workspaceLabel}</span>
            <ChevronRight className="h-3 w-3 shrink-0 text-[hsl(var(--muted-foreground)/0.5)]" />
          </>
        ) : null}
        {issueLabel ? <span className="shrink-0 tabular-nums text-[hsl(var(--muted-foreground))]">{issueLabel}</span> : null}
        <span className="truncate font-medium text-[hsl(var(--foreground))]">{title}</span>
      </div>
      <button
        type="button"
        onClick={onClose}
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}

function TimelineSection({
  loading,
  entries,
  error,
  actorProfiles,
}: {
  loading: boolean
  entries: WorkspaceIssueTimelineEntry[]
  error: string | null
  actorProfiles: Map<string, ActorProfile>
}) {
  const items = groupTimelineEntries(entries)
  return (
    <section>
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h2 className="text-base font-semibold">活动</h2>
        </div>
      </div>
      {loading ? (
        <div className="mt-4 space-y-2">
          <div className="h-12 animate-pulse rounded bg-[hsl(var(--muted))]" />
          <div className="h-12 animate-pulse rounded bg-[hsl(var(--muted))]" />
        </div>
      ) : error ? (
        <p className="mt-4 text-xs text-red-500">{error}</p>
      ) : entries.length === 0 ? (
        <p className="mt-4 text-xs text-[hsl(var(--muted-foreground))]">暂无活动。</p>
      ) : (
        <div className="mt-4 space-y-3">
          {items.map((item) => (
            item.kind === "activity" ? (
              <ActivityGroup key={item.id} entries={item.entries} actorProfiles={actorProfiles} />
            ) : (
              <CommentCard key={item.entry.id} entry={item.entry} actorProfiles={actorProfiles} />
            )
          ))}
          <div className="rounded-xl border border-[hsl(var(--border))] px-4 py-3">
            <div className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
              <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-xs">S</span>
              <span>留下评论...</span>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}

function ActivityGroup({
  entries,
  actorProfiles,
}: {
  entries: WorkspaceIssueTimelineEntry[]
  actorProfiles: Map<string, ActorProfile>
}) {
  return (
    <div className="space-y-2 text-sm text-[hsl(var(--muted-foreground))]">
      <button
        type="button"
        className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
      >
        <ChevronDown className="h-3.5 w-3.5" />
        {entries.length} 条动态
      </button>
      <div className="space-y-2 pl-6">
        {entries.map((entry) => {
          const actorType = String(entry.actor_type ?? "member")
          const actorId = String(entry.actor_id ?? "")
          return (
            <div key={entry.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 text-sm">
              <div className="flex min-w-0 items-center gap-2">
                <ActorBadge actorType={actorType} actorId={actorId} size="sm" profiles={actorProfiles} />
                <span className="truncate">
                  <span className="font-medium">{actorDisplayName(actorType, actorId, actorProfiles)}</span>{" "}
                  {formatAction(entry.action)}
                </span>
              </div>
              <span className="shrink-0 text-[hsl(var(--muted-foreground))]">{formatRelativeTime(entry.created_at)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function CommentCard({
  entry,
  actorProfiles,
}: {
  entry: WorkspaceIssueTimelineEntry
  actorProfiles: Map<string, ActorProfile>
}) {
  const actorType = String(entry.actor_type ?? "member")
  const actorId = String(entry.actor_id ?? "")
  return (
    <div className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      <div className="flex items-center gap-2 px-4 pt-4">
        <ActorBadge actorType={actorType} actorId={actorId} size="md" profiles={actorProfiles} />
        <span className="font-medium">{actorDisplayName(actorType, actorId, actorProfiles)}</span>
        <span className="text-sm text-[hsl(var(--muted-foreground))]">{formatRelativeTime(entry.created_at)}</span>
        <div className="ml-auto flex items-center gap-1 text-[hsl(var(--muted-foreground))]">
          <SmilePlus className="h-3.5 w-3.5" />
          <MoreHorizontal className="h-3.5 w-3.5" />
        </div>
      </div>
      <div className="px-16 py-3 text-[13px] leading-6 text-[hsl(var(--foreground))]">
        <div className="whitespace-pre-wrap">{entry.content}</div>
      </div>
      <div className="border-t border-[hsl(var(--border))] px-4 py-3">
        <div className="flex items-center gap-2 text-sm text-[hsl(var(--muted-foreground))]">
          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-xs">S</span>
          <span>回复...</span>
          <div className="ml-auto flex items-center gap-3">
            <Paperclip className="h-3.5 w-3.5" />
            <ArrowUp className="h-3.5 w-3.5" />
          </div>
        </div>
      </div>
    </div>
  )
}

function DetailSideSection({
  title,
  open,
  onOpenChange,
  children,
}: {
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  children: ReactNode
}) {
  return (
    <div>
      <button
        type="button"
        className={`mb-2 flex w-full items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors hover:bg-[hsl(var(--accent)/0.7)] ${
          open ? "" : "text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]"
        }`}
        onClick={() => onOpenChange(!open)}
      >
        {title}
        <ChevronRight
          className={`h-3 w-3 shrink-0 stroke-[2.5] text-[hsl(var(--muted-foreground))] transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
      </button>
      {open ? children : null}
    </div>
  )
}

function DetailPropRow({
  label,
  children,
  interactive = true,
}: {
  label: string
  children: ReactNode
  interactive?: boolean
}) {
  return (
    <div
      className={`-mx-2 col-span-2 grid min-h-8 grid-cols-subgrid items-center rounded-md px-2 ${
        interactive ? "transition-colors hover:bg-[hsl(var(--accent)/0.5)]" : ""
      }`}
    >
      <span className="text-xs text-[hsl(var(--muted-foreground))]">{label}</span>
      <div className="flex min-w-0 items-center gap-1.5 truncate text-xs">{children}</div>
    </div>
  )
}

function ExecutionLog({
  loading,
  tasks,
  error,
  taskSessionLinks = {},
  compact = false,
}: {
  loading: boolean
  tasks: WorkspaceIssueTaskRun[]
  error: string | null
  taskSessionLinks?: Record<string, SessionExtraInfo>
  compact?: boolean
}) {
  return (
    <section className={compact ? "pl-2" : "p-4"}>
      {!compact ? (
        <div className="mb-3 flex items-center gap-2 text-xs font-semibold uppercase text-[hsl(var(--muted-foreground))]">
          <PlayCircle className="h-3.5 w-3.5" />
          执行记录
        </div>
      ) : null}
      {loading ? (
        <div className="h-14 animate-pulse rounded bg-[hsl(var(--muted))]" />
      ) : error ? (
        <p className="text-xs text-red-500">{error}</p>
      ) : tasks.length === 0 ? (
        <p className="text-xs text-[hsl(var(--muted-foreground))]">暂无执行记录。</p>
      ) : (
        <div className="space-y-1">
          {tasks.map((task) => {
            const taskId = getTaskRunTaskId(task)
            const sessionId = taskId ? taskSessionLinks[taskId]?.session_id : null
            return (
              <div key={task.id} className="rounded-md px-2 py-1.5 transition-colors hover:bg-[hsl(var(--accent)/0.45)]">
                <div className="flex items-center gap-2">
                  <TaskStatusIcon status={task.status} />
                  <span className="min-w-0 flex-1 truncate text-xs font-medium">
                    {task.title || task.name || task.goal || task.id}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
                  <span>{formatDate(task.updated_at || task.completed_at || task.started_at || task.created_at)}</span>
                  {typeof sessionId === "string" && sessionId ? (
                    <a
                      href={`/chat/${encodeURIComponent(sessionId)}`}
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-[hsl(var(--primary))] hover:underline"
                    >
                      详情
                    </a>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function getTaskRunTaskId(task: WorkspaceIssueTaskRun): string {
  return String(task.task_id || task.id || "").trim()
}

function ActorInline({
  actorType,
  actorId,
  profiles,
}: {
  actorType?: unknown
  actorId?: unknown
  profiles: Map<string, ActorProfile>
}) {
  const id = String(actorId ?? "").trim()
  const type = String(actorType ?? "member").trim()
  const name = actorDisplayName(type, id, profiles)
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <ActorBadge actorType={actorType} actorId={actorId} size="sm" profiles={profiles} />
      <span className="truncate">{name}</span>
    </span>
  )
}

function UnassignedInline() {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 text-[hsl(var(--muted-foreground))]">
      <UnassignedBadge size="sm" />
      <span className="truncate">未分配</span>
    </span>
  )
}

function ActorBadge({
  actorType,
  actorId,
  size = "md",
  profiles,
}: {
  actorType?: unknown
  actorId?: unknown
  size?: "sm" | "md"
  profiles?: Map<string, ActorProfile>
}) {
  const id = String(actorId ?? "").trim()
  const type = String(actorType ?? "member").trim()
  const Icon = actorIcon(type)
  const label = actorTypeLabel(type)
  const profile = profiles?.get(actorKey(type, id))
  const name = profile?.name || id
  const initial = actorInitial(type, name)
  const status = actorStatus(profile?.status)
  const sizeClass = size === "sm" ? "h-5 w-5 text-[10px]" : "h-6 w-6 text-[11px]"
  const iconClass = size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5"

  if (!id) return <UnassignedBadge size={size} />

  return (
    <span className="group/actor relative inline-flex align-middle">
      <span
        className={`inline-flex ${sizeClass} shrink-0 items-center justify-center rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--background))] font-medium text-[hsl(var(--muted-foreground))] shadow-sm`}
        aria-label={`${label}：${name}`}
      >
        {profile?.avatarUrl ? (
          <img src={profile.avatarUrl} alt={name} className="h-full w-full rounded-full object-cover" />
        ) : type === "member" ? (
          initial
        ) : (
          <Icon className={iconClass} />
        )}
      </span>
      <span className="pointer-events-none absolute left-1/2 bottom-full z-50 mb-1 hidden -translate-x-1/2 whitespace-nowrap rounded border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2 py-0.5 text-xs text-[hsl(var(--popover-foreground))] shadow group-hover/actor:block">
        {name}
      </span>
      <span className="pointer-events-none absolute left-0 top-full z-50 mt-2 hidden w-[360px] rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-3 text-left text-[hsl(var(--popover-foreground))] shadow-xl group-hover/actor:block">
        <span className="grid grid-cols-[64px_minmax(0,1fr)] gap-4">
          <span
            className={`inline-flex h-16 w-16 shrink-0 items-center justify-center ${
              type === "squad" ? "rounded-md" : "rounded-full"
            } bg-[hsl(var(--muted))] text-lg font-semibold text-[hsl(var(--muted-foreground))]`}
          >
            {profile?.avatarUrl ? (
              <img src={profile.avatarUrl} alt={name} className="h-full w-full rounded-full object-cover" />
            ) : type === "member" ? (
              initial
            ) : (
              <Icon className="h-8 w-8" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-base font-semibold">{name}</span>
              <Globe2 className="h-4 w-4 shrink-0 text-[hsl(var(--muted-foreground))]" />
            </span>
            <span className={`mt-1 flex items-center gap-2 text-sm ${status.className}`}>
              <span className={`h-2 w-2 rounded-full ${status.dotClassName}`} />
              {status.label}
            </span>
          </span>
        </span>
        <span className="mt-4 grid gap-2 text-sm">
          {profile?.runtimeId ? (
            <span className="grid grid-cols-[72px_minmax(0,1fr)] items-center gap-4">
              <span className="text-[hsl(var(--muted-foreground))]">运行时</span>
              <span className="flex min-w-0 items-center gap-2">
                <Wifi className="h-4 w-4 shrink-0 text-emerald-600" />
                <span className="truncate">{profile.runtimeId}</span>
              </span>
            </span>
          ) : null}
          <span className="grid grid-cols-[72px_minmax(0,1fr)] items-center gap-4">
            <span className="text-[hsl(var(--muted-foreground))]">所有者</span>
            <span className="truncate">{profile?.ownerName || roleLabel(profile?.role ?? "") || label}</span>
          </span>
        </span>
      </span>
    </span>
  )
}

function UnassignedBadge({ size = "md" }: { size?: "sm" | "md" }) {
  const sizeClass = size === "sm" ? "h-5 w-5" : "h-6 w-6"
  const iconClass = size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5"
  return (
    <span className="group/actor relative inline-flex align-middle">
      <span
        className={`inline-flex ${sizeClass} shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]`}
        aria-label="未分配"
      >
        <UserRound className={iconClass} />
      </span>
      <span className="pointer-events-none absolute left-1/2 top-full z-50 mt-1 hidden -translate-x-1/2 whitespace-nowrap rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] px-2 py-1 text-xs text-[hsl(var(--popover-foreground))] shadow-lg group-hover/actor:block">
        未分配
      </span>
    </span>
  )
}

function actorIcon(type: string) {
  if (type === "agent") return Bot
  if (type === "squad") return UsersRound
  return UserRound
}

function actorTypeLabel(type: string): string {
  if (type === "agent") return "智能体"
  if (type === "squad") return "团队"
  if (type === "system") return "系统"
  return "成员"
}

function actorInitial(type: string, id: string): string {
  if (type !== "member") return ""
  return id.slice(0, 1).toUpperCase() || "U"
}

function actorStatus(status?: string) {
  const normalized = String(status ?? "").toLowerCase()
  if (normalized === "online" || normalized === "running" || normalized === "active") {
    return {
      label: "在线",
      className: "text-emerald-600",
      dotClassName: "bg-emerald-600",
    }
  }
  if (normalized === "offline" || normalized === "inactive" || normalized === "stopped") {
    return {
      label: "离线",
      className: "text-[hsl(var(--muted-foreground))]",
      dotClassName: "bg-[hsl(var(--muted-foreground)/0.45)]",
    }
  }
  return {
    label: normalized ? statusLabel(normalized) : "离线",
    className: normalized ? "text-emerald-600" : "text-[hsl(var(--muted-foreground))]",
    dotClassName: normalized ? "bg-emerald-600" : "bg-[hsl(var(--muted-foreground)/0.45)]",
  }
}

function statusLabel(status: string): string {
  if (status === "busy") return "忙碌"
  if (status === "idle") return "空闲"
  return status
}

function buildActorProfiles(
  members: WorkspaceMember[],
  agents: Array<Record<string, unknown>>,
): Map<string, ActorProfile> {
  const map = new Map<string, ActorProfile>()
  const memberNameById = new Map<string, string>()
  for (const member of members) {
    const id = String(member.user_id || member.id || "").trim()
    if (!id) continue
    const name = String(member.name || member.email || id)
    memberNameById.set(id, name)
    map.set(actorKey("member", id), {
      id,
      type: "member",
      name,
      subtitle: String(member.email || ""),
      avatarUrl: member.avatar_url ?? null,
      role: member.role,
    })
  }
  for (const agent of agents) {
    const id = String(agent.id || "").trim()
    if (!id) continue
    const ownerId = String(agent.owner_id || "").trim()
    map.set(actorKey("agent", id), {
      id,
      type: "agent",
      name: String(agent.name || id),
      subtitle: String(agent.visibility || "智能体"),
      description: String(agent.description || agent.instructions || ""),
      avatarUrl: typeof agent.avatar_url === "string" ? agent.avatar_url : null,
      status: String(agent.status || ""),
      ownerName: ownerId ? (memberNameById.get(ownerId) ?? ownerId) : undefined,
      runtimeId: String(agent.runtime_id || ""),
    })
  }
  return map
}

function countIssues(issues: WorkspaceIssue[]) {
  const status = new Map<IssueStatus, number>()
  const priority = new Map<IssuePriority, number>()
  for (const issue of issues) {
    const issueStatus = normalizeStatus(issue.status)
    const issuePriority = normalizePriority(issue.priority)
    status.set(issueStatus, (status.get(issueStatus) ?? 0) + 1)
    priority.set(issuePriority, (priority.get(issuePriority) ?? 0) + 1)
  }
  return { status, priority }
}

type TimelineRenderItem =
  | { kind: "activity"; id: string; entries: WorkspaceIssueTimelineEntry[] }
  | { kind: "comment"; entry: WorkspaceIssueTimelineEntry }

function groupTimelineEntries(entries: WorkspaceIssueTimelineEntry[]): TimelineRenderItem[] {
  const items: TimelineRenderItem[] = []
  let activityBuffer: WorkspaceIssueTimelineEntry[] = []
  const flushActivities = () => {
    if (activityBuffer.length === 0) return
    items.push({
      kind: "activity",
      id: `activity-${activityBuffer[0]?.id ?? items.length}`,
      entries: activityBuffer,
    })
    activityBuffer = []
  }
  for (const entry of entries) {
    if (hasTimelineCommentContent(entry.content)) {
      flushActivities()
      items.push({ kind: "comment", entry })
    } else {
      activityBuffer.push(entry)
    }
  }
  flushActivities()
  return items
}

function hasTimelineCommentContent(content: unknown): boolean {
  if (content == null) return false
  if (typeof content !== "string") return true
  const text = content.trim()
  if (!text || text === "{}" || text === "[]") return false
  try {
    const parsed = JSON.parse(text) as unknown
    if (Array.isArray(parsed)) return parsed.length > 0
    if (parsed && typeof parsed === "object") return Object.keys(parsed).length > 0
  } catch {
    return true
  }
  return true
}

function sortIssues(
  issues: WorkspaceIssue[],
  sortBy: SortBy,
  sortDirection: SortDirection,
): WorkspaceIssue[] {
  const priorityRank: Record<IssuePriority, number> = {
    urgent: 0,
    high: 1,
    medium: 2,
    low: 3,
    none: 4,
  }
  const sorted = [...issues]
  sorted.sort((left, right) => {
    let value = 0
    if (sortBy === "priority") {
      value = priorityRank[normalizePriority(left.priority)] - priorityRank[normalizePriority(right.priority)]
    } else if (sortBy === "updated_at" || sortBy === "created_at") {
      value = dateValue(left[sortBy]) - dateValue(right[sortBy])
    } else if (sortBy === "title") {
      value = String(left.title ?? "").localeCompare(String(right.title ?? ""), "zh-CN")
    } else {
      value = Number(left.position ?? 0) - Number(right.position ?? 0)
    }
    return sortDirection === "asc" ? value : -value
  })
  return sorted
}

function dateValue(value: unknown): number {
  const time = new Date(String(value ?? "")).getTime()
  return Number.isNaN(time) ? 0 : time
}

function actorKey(type: string, id: string): string {
  return `${type}:${id}`
}

function actorDisplayName(type: string, id: string, profiles?: Map<string, ActorProfile>): string {
  const normalizedId = String(id ?? "").trim()
  if (!normalizedId) return "未分配"
  return profiles?.get(actorKey(type, normalizedId))?.name || normalizedId
}

function roleLabel(role: string): string {
  if (role === "owner") return "所有者"
  if (role === "admin") return "管理员"
  if (role === "member") return "成员"
  return role
}

function StatusHeading({ status, count }: { status: IssueStatus; count: number }) {
  return (
    <div className="flex items-center gap-2">
      <span className="inline-flex items-center gap-1.5 text-[11.3px] font-semibold leading-[15px]">
        <StatusIcon status={status} />
        {STATUS_LABEL[status]}
      </span>
      <span className="text-[11.3px] leading-[15px] text-[hsl(var(--muted-foreground))]">{count}</span>
    </div>
  )
}

function StatusBadge({ status }: { status: IssueStatus }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded bg-[hsl(var(--muted))] px-1.5 py-0.5">
      <StatusIcon status={status} />
      {STATUS_LABEL[status]}
    </span>
  )
}

function PriorityBadge({ priority }: { priority: IssuePriority }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium ${PRIORITY_CLASS[priority]}`}>
      <PriorityIcon priority={priority} className="h-3 w-3" />
      {PRIORITY_LABEL[priority]}
    </span>
  )
}

function StatusIcon({ status }: { status: IssueStatus }) {
  if (status === "done") return <Check className={`h-3.5 w-3.5 ${STATUS_ICON_CLASS[status]}`} />
  if (status === "blocked") return <AlertCircle className={`h-3.5 w-3.5 ${STATUS_ICON_CLASS[status]}`} />
  if (status === "in_progress") return <CircleDotDashed className={`h-3.5 w-3.5 ${STATUS_ICON_CLASS[status]}`} />
  return <Circle className={`h-3.5 w-3.5 ${STATUS_ICON_CLASS[status]}`} />
}

function PriorityIcon({ priority, className }: { priority: IssuePriority; className?: string }) {
  const bars = { urgent: 4, high: 3, medium: 2, low: 1, none: 0 }[priority]
  const colorClass = PRIORITY_ICON_CLASS[priority]
  const classes = `${className ?? ""} ${colorClass}`
  if (bars === 0) return <span className={`${classes} inline-block text-center leading-none`}>-</span>
  return (
    <svg viewBox="0 0 16 16" className={classes} fill="currentColor" aria-hidden="true">
      {[0, 1, 2, 3].map((index) => (
        <rect
          key={index}
          x={1 + index * 4}
          y={12 - (index + 1) * 3}
          width="3"
          height={(index + 1) * 3}
          rx="0.5"
          opacity={index < bars ? 1 : 0.2}
        />
      ))}
    </svg>
  )
}

function TaskStatusIcon({ status }: { status?: string }) {
  if (status === "completed" || status === "done") return <Check className="h-3.5 w-3.5 text-emerald-500" />
  if (status === "failed" || status === "cancelled") return <AlertCircle className="h-3.5 w-3.5 text-red-500" />
  return <CircleDotDashed className="h-3.5 w-3.5 text-amber-500" />
}

function IssueSkeleton({ viewMode }: { viewMode: ViewMode }) {
  if (viewMode === "list") {
    return (
      <div className="flex-1 space-y-2 p-2">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="h-10 animate-pulse rounded-lg bg-[hsl(var(--muted))]" />
        ))}
      </div>
    )
  }
  return (
    <div className="flex flex-1 gap-4 overflow-hidden p-4">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} className="min-w-60 flex-1 space-y-2">
          <div className="h-4 w-20 animate-pulse rounded bg-[hsl(var(--muted))]" />
          <div className="h-24 animate-pulse rounded-lg bg-[hsl(var(--muted))]" />
          <div className="h-24 animate-pulse rounded-lg bg-[hsl(var(--muted))]" />
        </div>
      ))}
    </div>
  )
}

function normalizeStatus(status: unknown): IssueStatus {
  return BOARD_STATUSES.includes(status as IssueStatus) || status === "cancelled"
    ? (status as IssueStatus)
    : "backlog"
}

function normalizePriority(priority: unknown): IssuePriority {
  return ["urgent", "high", "medium", "low", "none"].includes(String(priority))
    ? (priority as IssuePriority)
    : "none"
}

function descriptionPreview(markdown: unknown): string {
  return String(markdown ?? "")
    .replace(/!file\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/^[\s>#]+/gm, "")
    .replace(/\s+/g, " ")
    .trim()
}

function formatDate(value: unknown): string {
  const text = String(value ?? "").trim()
  if (!text) return "-"
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  return date.toLocaleDateString("zh-CN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  })
}

function formatRelativeTime(value: unknown): string {
  const text = String(value ?? "").trim()
  if (!text) return "-"
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) return text
  const diffMs = Date.now() - date.getTime()
  const minute = 60_000
  const hour = 60 * minute
  const day = 24 * hour
  if (diffMs < minute) return "刚刚"
  if (diffMs < hour) return `${Math.max(1, Math.floor(diffMs / minute))}m ago`
  if (diffMs < day) return `${Math.max(1, Math.floor(diffMs / hour))}h ago`
  return `${Math.max(1, Math.floor(diffMs / day))}d ago`
}

function shortId(value: unknown): string {
  const text = String(value ?? "")
  return text.length > 12 ? `${text.slice(0, 8)}...` : text || "-"
}

function formatAction(action: unknown): string {
  const value = String(action ?? "updated")
  const labels: Record<string, string> = {
    updated: "更新了任务",
    issue_created: "创建了任务",
    issue_updated: "更新了任务",
    status_changed: "更新了状态",
    assignee_changed: "更新了负责人",
    priority_changed: "更新了优先级",
    comment_created: "添加了评论",
    task_started: "开始执行",
    task_completed: "完成执行",
    task_failed: "执行失败",
    task_cancelled: "取消执行",
  }
  return labels[value] ?? value.replaceAll("_", " ")
}

function formatUsage(usage?: WorkspaceIssueUsageSummary): string {
  if (!usage) return "-"
  const tokens = Number(usage.total_tokens ?? 0)
  const cost = Number(usage.total_cost_usd ?? 0)
  if (tokens && cost) return `${tokens.toLocaleString()} token · $${cost.toFixed(4)}`
  if (tokens) return `${tokens.toLocaleString()} token`
  if (cost) return `$${cost.toFixed(4)}`
  return "-"
}

function usageHasData(usage?: WorkspaceIssueUsageSummary): boolean {
  if (!usage) return false
  return Number(usage.total_tokens ?? 0) > 0 || Number(usage.total_cost_usd ?? 0) > 0
}

function iconButtonClass(active: boolean): string {
  return `inline-flex h-8 w-8 items-center justify-center rounded-lg border text-[hsl(var(--muted-foreground))] transition-colors ${
    active
      ? "border-[hsl(var(--border))] bg-[hsl(var(--accent))] text-[hsl(var(--foreground))]"
      : "border-[hsl(var(--border))] bg-[hsl(var(--card))] hover:bg-[hsl(var(--accent)/0.6)]"
  }`
}

function scopeButtonClass(active: boolean): string {
  return `h-8 rounded-lg border px-2.5 text-[13.2px] font-medium transition-colors ${
    active
      ? "border-[hsl(var(--border))] bg-[hsl(var(--accent))] text-[hsl(var(--foreground))] shadow-[inset_0_0_0_1px_hsl(var(--border))]"
      : "border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent)/0.5)]"
  }`
}
