import type {
  IssueAssigneeType,
  ProdUser,
  UserWorkspace,
  WorkspaceIssue,
  WorkspaceMember,
} from "@blade-hq/agent-kit/react"
import { prodSolutionApi, useAuthStore } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowLeftRight,
  Bot,
  BriefcaseBusiness,
  Calendar,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  Maximize2,
  Minimize2,
  MoreHorizontal,
  Paperclip,
  UsersRound,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import type { ReactNode } from "react"
import { toast } from "sonner"
import { useLocation } from "wouter"
import { FloatingAgentChat } from "../../common/FloatingAgentChat"
import { StudioSharedSidebar } from "../StudioSharedSidebar"
import { ProdWorkspaceIssuesPanel } from "./ProdWorkspaceIssuesPanel"

const ISSUE_STATUS_LABEL = {
  backlog: "待规划",
  todo: "待办",
  in_progress: "进行中",
  in_review: "待确认",
  done: "已完成",
  blocked: "已阻塞",
  cancelled: "已取消",
} as const

const ISSUE_PRIORITY_LABEL = {
  urgent: "紧急",
  high: "高",
  medium: "中",
  low: "低",
  none: "无优先级",
} as const

const WORKSPACE_ASSISTANT_BIZ_ROLE_ID = "multica_assistant"

type DuplicateIssueNotice = {
  id?: string
  identifier?: string
  title?: string
}

type BucketedIssuesData = Array<readonly [string, { issues?: WorkspaceIssue[] }]>
type CreateIssueAssigneeOption = {
  value: string
  label: string
  type: IssueAssigneeType | null
  id: string
  avatarUrl?: string | null
  group?: "成员" | "智能体"
}
type CreateIssueSelectOption = readonly [string, string] | CreateIssueAssigneeOption

export function ProdWorkspacePage({
  workspaceSlug,
  issueId,
}: {
  workspaceSlug?: string
  issueId?: string
}) {
  const [, setLocation] = useLocation()
  const queryClient = useQueryClient()
  const currentUser = useAuthStore((state) => state.user)

  const workspacesQuery = useQuery({
    queryKey: ["prod-users", "workspaces"],
    queryFn: () => prodSolutionApi.listUserWorkspaces(),
  })
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState("")
  const workspaceItems = workspacesQuery.data ?? []
  useEffect(() => {
    if (!workspaceItems.length) {
      setSelectedWorkspaceId("")
      return
    }
    if (workspaceSlug) {
      const routeWorkspace = workspaceItems.find(
        (item) => item.slug === workspaceSlug || item.id === workspaceSlug,
      )
      if (routeWorkspace && selectedWorkspaceId !== routeWorkspace.id) {
        setSelectedWorkspaceId(String(routeWorkspace.id))
        return
      }
    }
    if (!selectedWorkspaceId || !workspaceItems.some((item) => item.id === selectedWorkspaceId)) {
      setSelectedWorkspaceId(String(workspaceItems[0]?.id ?? ""))
    }
  }, [workspaceItems, selectedWorkspaceId, workspaceSlug])

  const workspaceDetailQuery = useQuery({
    queryKey: ["prod-users", "workspace-detail", selectedWorkspaceId],
    queryFn: () => prodSolutionApi.getUserWorkspace(selectedWorkspaceId),
    enabled: !!selectedWorkspaceId,
  })
  const selectedWorkspace = useMemo(
    () => workspaceItems.find((item) => item.id === selectedWorkspaceId) ?? null,
    [workspaceItems, selectedWorkspaceId],
  )
  const [issueDialogOpen, setIssueDialogOpen] = useState(false)
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false)
  const [workspaceName, setWorkspaceName] = useState("")
  const [workspaceDescription, setWorkspaceDescription] = useState("")
  const [workspaceMemberUserIds, setWorkspaceMemberUserIds] = useState<string[]>([])
  const [workspaceMemberSelectOpen, setWorkspaceMemberSelectOpen] = useState(false)
  const [issueTitle, setIssueTitle] = useState("")
  const [issueDescription, setIssueDescription] = useState("")
  const [issuePriority, setIssuePriority] = useState("none")
  const [issueStatus, setIssueStatus] = useState("todo")
  const [issueAssigneeType, setIssueAssigneeType] = useState<IssueAssigneeType | "">("")
  const [issueAssigneeId, setIssueAssigneeId] = useState("")
  const [issueAssigneeName, setIssueAssigneeName] = useState("")
  const [issueProject, setIssueProject] = useState("")
  const [issueStartDate, setIssueStartDate] = useState("")
  const [issueDueDate, setIssueDueDate] = useState("")
  const [issueKeepOpen, setIssueKeepOpen] = useState(false)
  const [issueDialogExpanded, setIssueDialogExpanded] = useState(false)
  const [duplicateIssueNotice, setDuplicateIssueNotice] = useState<DuplicateIssueNotice | null>(null)

  const workspaceAgentsQuery = useQuery({
    queryKey: ["prod-users", "workspace-agents", selectedWorkspaceId, issueDialogOpen],
    queryFn: () => prodSolutionApi.listWorkspaceAgents(selectedWorkspaceId),
    enabled: issueDialogOpen && !!selectedWorkspaceId,
  })
  const workspaceMembersQuery = useQuery({
    queryKey: ["prod-users", "workspace-members", selectedWorkspaceId, issueDialogOpen],
    queryFn: () => prodSolutionApi.listWorkspaceMembers(selectedWorkspaceId),
    enabled: issueDialogOpen && !!selectedWorkspaceId,
  })
  const prodUsersQuery = useQuery({
    queryKey: ["prod-users", "workspace-create-users", workspaceDialogOpen],
    queryFn: () => prodSolutionApi.listProdUsers(),
    enabled: workspaceDialogOpen,
  })
  const assigneeOptions = useMemo<CreateIssueAssigneeOption[]>(() => {
    const members = (workspaceMembersQuery.data ?? [])
      .map((item: WorkspaceMember): CreateIssueAssigneeOption | null => {
        const id = String(item.user_id || item.id || "").trim()
        const role = String(item.role || "").trim().toLowerCase()
        const name = String(item.name || "").trim()
        const email = String(item.email || "").trim()
        if (!id || role === "system" || name.toLowerCase() === "system" || email.toLowerCase() === "system") {
          return null
        }
        return {
          value: `member:${id}`,
          label: name || email || id,
          type: "member" as const,
          id,
          avatarUrl: item.avatar_url ?? null,
          group: "成员" as const,
        }
      })
      .filter((item): item is CreateIssueAssigneeOption => item !== null)
    const agents = (workspaceAgentsQuery.data ?? [])
      .map((item): CreateIssueAssigneeOption | null => {
        const id = String(item.id ?? "").trim()
        if (!id) return null
        return {
          value: `agent:${id}`,
          label: String(item.name || id),
          type: "agent" as const,
          id,
          group: "智能体" as const,
        }
      })
      .filter((item): item is CreateIssueAssigneeOption => item !== null)
    return [
      { value: "", label: "未分配", type: null, id: "" },
      ...members,
      ...agents,
    ]
  }, [workspaceAgentsQuery.data, workspaceMembersQuery.data])
  const assistantSessionQuery = useQuery({
    queryKey: [
      "prod-workspace-assistant-session",
      selectedWorkspaceId,
      WORKSPACE_ASSISTANT_BIZ_ROLE_ID,
    ],
    queryFn: () =>
      prodSolutionApi.getWorkspaceAssistantSession(
        selectedWorkspaceId,
        WORKSPACE_ASSISTANT_BIZ_ROLE_ID,
      ),
    enabled: !!selectedWorkspaceId,
  })
  const assistantSessionMutation = useMutation({
    mutationFn: (sessionId: string) =>
      prodSolutionApi.upsertWorkspaceAssistantSession(selectedWorkspaceId, {
        biz_role_id: WORKSPACE_ASSISTANT_BIZ_ROLE_ID,
        session_id: sessionId,
      }),
    onSuccess: (record) => {
      queryClient.setQueryData(
        [
          "prod-workspace-assistant-session",
          selectedWorkspaceId,
          WORKSPACE_ASSISTANT_BIZ_ROLE_ID,
        ],
        record,
      )
    },
  })
  const openIssueDetail = useCallback(
    (nextIssueId: string) => {
      const slug = selectedWorkspace?.slug || selectedWorkspaceId
      setLocation(
        `/studio/prod_workspaces/${encodeURIComponent(slug)}/issue/${encodeURIComponent(nextIssueId)}`,
      )
    },
    [selectedWorkspace?.slug, selectedWorkspaceId, setLocation],
  )
  const handleIssueCreateError = useCallback(
    async (error: Error) => {
      const duplicate = parseDuplicateIssueError(error.message)
      if (!duplicate) {
        toast.error(error.message || "创建任务失败")
        return
      }

      const cachedIssues =
        queryClient
          .getQueryData<BucketedIssuesData>([
            "prod-workspace-issues",
            "bucketed",
            selectedWorkspaceId,
          ])
          ?.flatMap(([, payload]) => payload.issues ?? []) ?? []
      let issue = findDuplicateIssue(cachedIssues, duplicate)
      if (!issue) {
        try {
          const payload = await prodSolutionApi.queryWorkspaceIssues(selectedWorkspaceId, {
            limit: 100,
            offset: 0,
            open_only: true,
          })
          issue = findDuplicateIssue(payload.issues, duplicate)
        } catch {
          // 看板缓存找不到时只展示提示，不阻断用户继续编辑。
        }
      }

      const notice = {
        ...duplicate,
        id: typeof issue?.id === "string" ? issue.id : undefined,
        title: String(issue?.title || duplicate.title || issueTitle),
      }
      setDuplicateIssueNotice(notice)
      toast.error("存在同名任务", {
        description: `${notice.identifier ? `${notice.identifier} ` : ""}${notice.title ?? ""}`.trim(),
        action: notice.id
          ? {
              label: "查看",
              onClick: () => {
                setIssueDialogOpen(false)
                openIssueDetail(notice.id as string)
              },
            }
          : undefined,
      })
    },
    [issueTitle, openIssueDetail, queryClient, selectedWorkspaceId],
  )
  const issueCreateMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.createWorkspaceIssue(selectedWorkspaceId, {
        title: issueTitle,
        description: issueDescription || undefined,
        priority: (issuePriority as "urgent" | "high" | "medium" | "low" | "none") || undefined,
        status:
          (issueStatus as
            | "backlog"
            | "todo"
            | "in_progress"
            | "in_review"
            | "done"
            | "blocked"
            | "cancelled") || undefined,
        assignee_type: issueAssigneeType || undefined,
        assignee_id: issueAssigneeId || undefined,
        assignee: issueAssigneeId ? undefined : issueAssigneeName || undefined,
        project: issueProject || undefined,
      }),
    onSuccess: () => {
      setDuplicateIssueNotice(null)
      if (!issueKeepOpen) setIssueDialogOpen(false)
      setIssueTitle("")
      setIssueDescription("")
      setIssueAssigneeId("")
      setIssueAssigneeType("")
      setIssueAssigneeName("")
      setIssueProject("")
      setIssueStartDate("")
      setIssueDueDate("")
      setIssueStatus("todo")
      setIssuePriority("none")
      queryClient.invalidateQueries({
        queryKey: ["prod-workspace-issues", "bucketed", selectedWorkspaceId],
      })
    },
    onError: (error) => {
      void handleIssueCreateError(error)
    },
  })
  const workspaceCreateMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.createUserWorkspace({
        name: workspaceName,
        description: workspaceDescription || undefined,
        member_user_ids: workspaceMemberUserIds,
      }),
    onSuccess: (created) => {
      setWorkspaceDialogOpen(false)
      setWorkspaceName("")
      setWorkspaceDescription("")
      setWorkspaceMemberUserIds([])
      workspacesQuery.refetch()
      if (created.id) {
        setSelectedWorkspaceId(String(created.id))
      }
    },
  })
  const prodUsers = prodUsersQuery.data ?? []
  const selectedWorkspaceMemberIds = useMemo(
    () => new Set(workspaceMemberUserIds),
    [workspaceMemberUserIds],
  )
  const selectedWorkspaceMembers = useMemo(
    () =>
      prodUsers.filter((user) => {
        const userId = String(user.sub || "").trim()
        return selectedWorkspaceMemberIds.has(userId)
      }),
    [prodUsers, selectedWorkspaceMemberIds],
  )
  const availableWorkspaceMembers = useMemo(
    () =>
      prodUsers.filter((user) => {
        const userId = String(user.sub || "").trim()
        return (
          userId &&
          !selectedWorkspaceMemberIds.has(userId) &&
          !isSystemProdUser(user) &&
          !isCurrentProdUser(user, currentUser)
        )
      }),
    [currentUser, prodUsers, selectedWorkspaceMemberIds],
  )
  const addWorkspaceMember = useCallback((userId: string) => {
    const normalizedUserId = userId.trim()
    if (!normalizedUserId) return
    setWorkspaceMemberUserIds((current) =>
      current.includes(normalizedUserId) ? current : [...current, normalizedUserId],
    )
    setWorkspaceMemberSelectOpen(false)
  }, [])
  const removeWorkspaceMember = useCallback((userId: string) => {
    setWorkspaceMemberUserIds((current) => current.filter((item) => item !== userId))
  }, [])
  const closeWorkspaceDialog = useCallback(() => {
    setWorkspaceDialogOpen(false)
    setWorkspaceMemberUserIds([])
    setWorkspaceMemberSelectOpen(false)
  }, [])

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey="work"
        onGoSolution={() => setLocation("/studio/prod_solution")}
        onGoAgent={() => setLocation("/studio/prod_agents")}
        onGoUser={() => setLocation("/studio/prod_users")}
        onGoWork={() => setLocation("/studio/prod_workspaces")}
        onGoSkill={() => setLocation("/studio/prod_agents/skills")}
        onGoDesign={() => setLocation("/studio/prod_agents/design")}
      />
      <main className="flex-1 overflow-hidden">
        <div className="h-full overflow-auto">
          <div className="grid h-full min-h-0 grid-cols-1 gap-0 lg:grid-cols-[240px_minmax(0,1fr)]">
            <div className="min-h-0 border-r border-[hsl(var(--border))] p-3">
              <div className="mb-2 mt-2 text-lg font-semibold">工作区</div>
              <div className="mb-2 flex items-center justify-between">
                <div className="text-xs text-[hsl(var(--muted-foreground))]">工作区列表</div>
                <button
                  type="button"
                  className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
                  onClick={() => setWorkspaceDialogOpen(true)}
                >
                  新增
                </button>
              </div>
              {workspacesQuery.isLoading ? (
                <div className="text-xs text-[hsl(var(--muted-foreground))]">加载工作区中...</div>
              ) : workspacesQuery.isError ? (
                <div className="text-xs text-red-500">{workspacesQuery.error.message}</div>
              ) : workspaceItems.length === 0 ? (
                <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无工作区</div>
              ) : (
                <div className="space-y-2">
                  {workspaceItems.map((item: UserWorkspace) => (
                    <button
                      key={item.id}
                      type="button"
                      className={`w-full rounded border px-2 py-1.5 text-left text-xs ${
                        selectedWorkspaceId === item.id
                          ? "border-[hsl(var(--primary))] bg-[hsl(var(--muted)/0.3)]"
                          : "border-[hsl(var(--border))]"
                      }`}
                      onClick={() => {
                        setSelectedWorkspaceId(item.id)
                        setLocation("/studio/prod_workspaces")
                      }}
                    >
                      <div className="font-medium">{item.name || item.id}</div>
                      <div className="text-[hsl(var(--muted-foreground))]">{item.slug || "-"}</div>
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="min-h-0 overflow-hidden">
              {!selectedWorkspaceId ? (
                <div className="text-sm text-[hsl(var(--muted-foreground))]">请选择一个工作区</div>
              ) : workspaceDetailQuery.isLoading ? (
                <div className="text-sm text-[hsl(var(--muted-foreground))]">加载详情中...</div>
              ) : workspaceDetailQuery.isError ? (
                <div className="text-sm text-red-500">{workspaceDetailQuery.error.message}</div>
              ) : (
                <div className="flex h-full min-h-0 flex-col">
                  <ProdWorkspaceIssuesPanel
                    workspaceId={selectedWorkspaceId}
                    workspaceLabel={selectedWorkspace?.slug || selectedWorkspace?.name || "工作区"}
                    selectedIssueId={issueId}
                    detailOnly={!!issueId}
                    onSelectIssue={(nextIssueId) => {
                      openIssueDetail(nextIssueId)
                    }}
                    onCloseIssue={() => setLocation("/studio/prod_workspaces")}
                    onCreateIssue={() => setIssueDialogOpen(true)}
                  />
                </div>
              )}
            </div>
          </div>
        </div>
      </main>
      {issueDialogOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm">
          <div
            className={`flex w-full flex-col overflow-visible rounded-[14px] border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl transition-all duration-300 ${
              issueDialogExpanded ? "h-5/6 max-w-4xl" : "h-96 max-w-2xl"
            }`}
          >
            <div className="flex shrink-0 items-center justify-between px-5 pb-2 pt-3">
              <div className="flex min-w-0 items-center gap-1.5 text-xs">
                <span className="truncate text-[hsl(var(--muted-foreground))]">
                  {selectedWorkspace?.name || selectedWorkspace?.slug || "我的工作区"}
                </span>
                <ChevronRight className="h-3 w-3 text-[hsl(var(--muted-foreground)/0.5)]" />
                <span className="font-medium">手动创建</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  className="rounded-sm p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.7)] hover:text-[hsl(var(--foreground))]"
                  onClick={() => setIssueDialogExpanded((value) => !value)}
                  title={issueDialogExpanded ? "收起" : "展开"}
                >
                  {issueDialogExpanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
                </button>
                <button
                  type="button"
                  className="rounded-sm p-1.5 text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.7)] hover:text-[hsl(var(--foreground))]"
                  onClick={() => setIssueDialogOpen(false)}
                  title="关闭"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>

            <div className="shrink-0 px-5 pb-2">
              <input
                value={issueTitle}
                onChange={(event) => {
                  setIssueTitle(event.target.value)
                  setDuplicateIssueNotice(null)
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                    issueCreateMutation.mutate()
                  }
                }}
                className="w-full border-0 bg-transparent px-0 text-lg font-semibold leading-8 outline-none placeholder:text-[hsl(var(--muted-foreground))]"
                placeholder="issue 标题"
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-5">
              <textarea
                value={issueDescription}
                onChange={(event) => setIssueDescription(event.target.value)}
                className="min-h-full w-full resize-none border-0 bg-transparent px-0 text-sm leading-6 outline-none placeholder:text-[hsl(var(--muted-foreground))]"
                placeholder="添加描述..."
              />
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-4 py-2">
              <CreateIssueSelectPill
                icon={<Circle className="h-3.5 w-3.5" />}
                variant="status"
                value={issueStatus}
                onChange={setIssueStatus}
                options={Object.entries(ISSUE_STATUS_LABEL)}
              />
              <CreateIssueSelectPill
                variant="priority"
                value={issuePriority}
                onChange={setIssuePriority}
                options={Object.entries(ISSUE_PRIORITY_LABEL)}
              />
              <CreateIssueSelectPill
                icon={<Bot className="h-3.5 w-3.5" />}
                variant="assignee"
                value={issueAssigneeType && issueAssigneeId ? `${issueAssigneeType}:${issueAssigneeId}` : ""}
                onChange={(value) => {
                  const parsed = parseCreateIssueAssigneeValue(value)
                  setIssueAssigneeType(parsed.type)
                  setIssueAssigneeId(parsed.id)
                  setIssueAssigneeName("")
                }}
                options={assigneeOptions}
              />
              <CreateIssueDatePill
                icon={<CalendarClock className="h-3.5 w-3.5" />}
                value={issueStartDate}
                onChange={setIssueStartDate}
                placeholder="开始日期"
              />
              <CreateIssueDatePill
                icon={<Calendar className="h-3.5 w-3.5" />}
                value={issueDueDate}
                onChange={setIssueDueDate}
                placeholder="截止日期"
              />
              <CreateIssueTextPill
                icon={<BriefcaseBusiness className="h-3.5 w-3.5" />}
                value={issueProject}
                onChange={setIssueProject}
                placeholder="无项目"
              />
              <button
                type="button"
                className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] px-3 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.65)]"
                title="更多"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </div>

            {duplicateIssueNotice ? (
              <div className="flex shrink-0 items-center justify-between gap-3 px-5 pb-2 text-xs text-red-500">
                <span className="min-w-0 truncate">
                  存在同名任务：
                  {duplicateIssueNotice.identifier ? `${duplicateIssueNotice.identifier} ` : ""}
                  {duplicateIssueNotice.title || issueTitle}
                </span>
                {duplicateIssueNotice.id ? (
                  <button
                    type="button"
                    className="shrink-0 rounded border border-red-200 px-2 py-1 text-red-600 hover:bg-red-50"
                    onClick={() => {
                      setIssueDialogOpen(false)
                      openIssueDetail(duplicateIssueNotice.id as string)
                    }}
                  >
                    查看
                  </button>
                ) : null}
              </div>
            ) : issueCreateMutation.isError ? (
              <div className="shrink-0 px-5 pb-2 text-xs text-red-500">{issueCreateMutation.error.message}</div>
            ) : null}
            {issueCreateMutation.isSuccess && issueKeepOpen ? (
              <div className="shrink-0 px-5 pb-2 text-xs text-emerald-600">issue 已创建，可以继续创建下一个。</div>
            ) : null}

            <div className="flex shrink-0 flex-col gap-2 border-t border-[hsl(var(--border))] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-h-7 items-center gap-2">
                <label
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                  title="添加附件"
                >
                  <Paperclip className="h-4 w-4" />
                  <input type="file" className="sr-only" />
                </label>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  className="border-beam group inline-flex h-8 shrink-0 items-center gap-1.5 rounded-sm border border-[hsl(var(--primary)/0.25)] bg-[hsl(var(--primary)/0.06)] px-2 text-xs text-[hsl(var(--muted-foreground))] transition-colors hover:bg-[hsl(var(--primary)/0.1)] hover:text-[hsl(var(--foreground))]"
                  title="切换到智能体创建"
                >
                  <ArrowLeftRight className="h-3.5 w-3.5 text-[hsl(var(--primary)/0.8)] transition-transform duration-300 group-hover:rotate-180" />
                  切换到智能体
                </button>
                <div className="flex h-8 shrink-0 select-none items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                  <button
                    type="button"
                    role="switch"
                    aria-checked={issueKeepOpen}
                    onClick={() => setIssueKeepOpen((value) => !value)}
                    className={`relative h-4 w-8 rounded-full transition-colors ${
                      issueKeepOpen ? "bg-[hsl(var(--primary))]" : "bg-[hsl(var(--muted))]"
                    }`}
                  >
                    <span
                      className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-transform ${
                        issueKeepOpen ? "translate-x-[17px]" : "translate-x-0.5"
                      }`}
                    />
                  </button>
                  继续创建
                </div>
                <button
                  type="button"
                  disabled={!issueTitle.trim() || issueCreateMutation.isPending}
                  className="inline-flex h-8 items-center gap-1.5 rounded-md bg-neutral-500 px-3 text-sm font-medium text-white transition-colors hover:bg-neutral-600 disabled:cursor-not-allowed disabled:opacity-60"
                  onClick={() => issueCreateMutation.mutate()}
                >
                  {issueCreateMutation.isPending ? "创建中..." : "创建 issue"}
                  {!issueCreateMutation.isPending ? <Check className="h-3.5 w-3.5" /> : null}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
      {workspaceDialogOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
          <div className="w-full max-w-lg rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-xl">
            <div className="mb-3 text-base font-semibold">新增工作区</div>
            <div className="space-y-3">
              <div>
                <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">名称（必填）</div>
                <input
                  value={workspaceName}
                  onChange={(e) => setWorkspaceName(e.target.value)}
                  className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                  placeholder="例如：我的工作"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">描述</div>
                <textarea
                  value={workspaceDescription}
                  onChange={(e) => setWorkspaceDescription(e.target.value)}
                  className="h-24 w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                  placeholder="工作区用途说明"
                />
              </div>
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 text-xs text-[hsl(var(--muted-foreground))]">
                    <UsersRound className="h-3.5 w-3.5" />
                    参与用户
                  </div>
                </div>
                <div className="space-y-2">
                  <div className="relative">
                    <button
                      type="button"
                      disabled={prodUsersQuery.isLoading || prodUsersQuery.isError}
                      className="flex h-9 w-full items-center justify-between rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 text-left text-sm disabled:cursor-not-allowed disabled:opacity-60"
                      onClick={() => setWorkspaceMemberSelectOpen((value) => !value)}
                    >
                      <span className="truncate text-[hsl(var(--muted-foreground))]">
                        {prodUsersQuery.isLoading
                          ? "加载用户中..."
                          : prodUsersQuery.isError
                            ? "用户加载失败"
                            : "选择参与用户"}
                      </span>
                      <ChevronDown className="h-4 w-4 text-[hsl(var(--muted-foreground))]" />
                    </button>
                    {workspaceMemberSelectOpen ? (
                      <div className="absolute left-0 right-0 top-10 z-10 max-h-56 overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-lg">
                        {availableWorkspaceMembers.length ? (
                          availableWorkspaceMembers.map((user: ProdUser) => {
                            const userId = String(user.sub || "").trim()
                            const label = workspaceUserLabel(user)
                            return (
                              <button
                                key={userId}
                                type="button"
                                className="flex w-full items-center gap-2 px-2 py-2 text-left text-sm hover:bg-[hsl(var(--accent)/0.65)]"
                                onClick={() => addWorkspaceMember(userId)}
                              >
                                <WorkspaceUserAvatar label={label} />
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate font-medium">{label}</span>
                                  <span className="block truncate text-xs text-[hsl(var(--muted-foreground))]">
                                    {user.email || user.preferred_username || userId}
                                  </span>
                                </span>
                              </button>
                            )
                          })
                        ) : (
                          <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                            暂无可选用户
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                  {prodUsersQuery.isError ? (
                    <div className="text-xs text-red-500">{prodUsersQuery.error.message}</div>
                  ) : null}
                  {selectedWorkspaceMembers.length ? (
                    <div className="flex flex-wrap gap-1.5">
                      {selectedWorkspaceMembers.map((user: ProdUser) => {
                        const userId = String(user.sub || "").trim()
                        const label = workspaceUserLabel(user)
                        return (
                          <span
                            key={userId}
                            className="inline-flex h-8 max-w-full items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--muted)/0.45)] pl-1 pr-2 text-xs"
                          >
                            <WorkspaceUserAvatar label={label} />
                            <span className="truncate">{label}</span>
                            <button
                              type="button"
                              className="rounded-full p-0.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                              onClick={() => removeWorkspaceMember(userId)}
                              title="移除"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </span>
                        )
                      })}
                    </div>
                  ) : null}
                </div>
              </div>
              {workspaceCreateMutation.isError ? (
                <div className="text-xs text-red-500">{workspaceCreateMutation.error.message}</div>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="rounded border border-[hsl(var(--border))] px-3 py-1.5 text-xs"
                  onClick={closeWorkspaceDialog}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!workspaceName.trim() || workspaceCreateMutation.isPending}
                  className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60"
                  onClick={() => workspaceCreateMutation.mutate()}
                >
                  {workspaceCreateMutation.isPending ? "创建中..." : "确认创建"}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
      {selectedWorkspaceId && !assistantSessionQuery.isPending ? (
        <FloatingAgentChat
          key={selectedWorkspaceId}
          sessionId={assistantSessionQuery.data?.session_id ?? null}
          sessionKey={`prod-workspace:${selectedWorkspaceId}:multica-assistant`}
          solutionId="multica"
          bizRoleId={WORKSPACE_ASSISTANT_BIZ_ROLE_ID}
          intent="AI"
          title="AI"
          onSessionCreated={async ({ sessionId: createdSessionId }) => {
            await assistantSessionMutation.mutateAsync(createdSessionId)
          }}
          initialPromptKey={`prod-workspace:${selectedWorkspaceId}:multica-assistant:init`}
          initialPrompt={[
            "你是当前工作区的任务助手。",
            `当前 workspace_id: ${selectedWorkspaceId} 。熟悉一下当前工作区情况，不需要总结。当你准备好可以接受任务时告诉我`,
          ]
            .filter(Boolean)
            .join("\n")}
        />
      ) : null}
    </div>
  )
}

function CreateIssueSelectPill({
  icon,
  variant = "default",
  value,
  onChange,
  options,
}: {
  icon?: ReactNode
  variant?: "default" | "status" | "priority" | "assignee"
  value: string
  onChange: (value: string) => void
  options: ReadonlyArray<CreateIssueSelectOption>
}) {
  const [open, setOpen] = useState(false)
  const normalizedOptions = options.map(normalizeCreateIssueSelectOption)
  const selectedOption = normalizedOptions.find((option) => option.value === value)
  const label = selectedOption?.label ?? value
  return (
    <div className="relative">
      <button
        type="button"
        className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 text-xs text-[hsl(var(--foreground))] shadow-sm transition-colors hover:bg-[hsl(var(--accent)/0.65)]"
        onClick={() => setOpen((current) => !current)}
      >
        {renderCreateIssueOptionIcon(variant, value, icon, selectedOption)}
        <span>{label}</span>
        <ChevronDown className="h-3 w-3 text-[hsl(var(--muted-foreground))]" />
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-[70] mt-1 max-h-72 min-w-52 overflow-y-auto rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-1.5 shadow-xl">
          {normalizedOptions.map((option, index) => {
            const previousGroup = normalizedOptions[index - 1]?.group
            const showGroup = option.group && option.group !== previousGroup
            return (
              <div key={option.value || "unassigned"}>
                {showGroup ? (
                  <div className="px-2 pb-1 pt-2 text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
                    {option.group}
                  </div>
                ) : null}
                <button
                  type="button"
                  className="flex h-9 w-full items-center gap-2 rounded-md px-2 text-left text-sm transition-colors hover:bg-[hsl(var(--accent))]"
                  onClick={() => {
                    onChange(option.value)
                    setOpen(false)
                  }}
                >
                  {renderCreateIssueOptionIcon(variant, option.value, icon, option)}
                  <span className="min-w-0 flex-1 truncate">{option.label}</span>
                  {option.value === value ? <Check className="h-4 w-4 text-[hsl(var(--muted-foreground))]" /> : null}
                </button>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function normalizeCreateIssueSelectOption(option: CreateIssueSelectOption): CreateIssueAssigneeOption {
  if (!("value" in option)) {
    return {
      value: option[0],
      label: option[1],
      type: null,
      id: option[0],
    }
  }
  return option
}

function CreateIssueDatePill({
  icon,
  value,
  onChange,
  placeholder,
}: {
  icon: ReactNode
  value: string
  onChange: (value: string) => void
  placeholder: string
}) {
  const [open, setOpen] = useState(false)
  return (
    <div className="relative">
      <button
        type="button"
        className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 text-xs text-[hsl(var(--muted-foreground))] shadow-sm transition-colors hover:bg-[hsl(var(--accent)/0.65)]"
        onClick={() => setOpen((current) => !current)}
      >
        {icon}
        <span>{value || placeholder}</span>
      </button>
      {open ? (
        <div className="absolute left-0 top-full z-[70] mt-1 w-56 rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--popover))] p-3 shadow-xl">
          <div className="mb-2 text-xs font-medium text-[hsl(var(--muted-foreground))]">{placeholder}</div>
          <input
            type="date"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            className="h-9 w-full rounded-md border border-[hsl(var(--border))] bg-transparent px-2 text-sm outline-none focus:border-[hsl(var(--primary))]"
          />
          <div className="mt-2 flex justify-end gap-1">
            <button
              type="button"
              className="rounded-md px-2 py-1 text-xs text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))]"
              onClick={() => {
                onChange("")
                setOpen(false)
              }}
            >
              清除
            </button>
            <button
              type="button"
              className="rounded-md px-2 py-1 text-xs text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]"
              onClick={() => setOpen(false)}
            >
              完成
            </button>
          </div>
        </div>
      ) : null}
    </div>
  )
}

function CreateIssueTextPill({
  icon,
  value,
  onChange,
  placeholder,
}: {
  icon: ReactNode
  value: string
  onChange: (value: string) => void
  placeholder: string
}) {
  return (
    <label className="inline-flex h-7 items-center gap-1.5 rounded-full border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-3 text-xs text-[hsl(var(--foreground))] transition-colors hover:bg-[hsl(var(--accent)/0.65)]">
      {icon}
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="w-20 border-0 bg-transparent p-0 text-xs outline-none placeholder:text-[hsl(var(--muted-foreground))]"
        placeholder={placeholder}
      />
    </label>
  )
}

function renderCreateIssueOptionIcon(
  variant: "default" | "status" | "priority" | "assignee",
  value: string,
  fallback?: ReactNode,
  option?: CreateIssueAssigneeOption,
) {
  if (variant === "priority") return <CreateIssuePriorityIcon priority={value} />
  if (variant === "status") return <Circle className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
  if (variant === "assignee") {
    if (!value) return <span className="w-4 text-center text-[hsl(var(--muted-foreground))]">-</span>
    if (value.startsWith("member:")) {
      return <CreateIssueMemberAvatar option={option} />
    }
    if (value.startsWith("squad:")) {
      return <UsersRound className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
    }
    return <Bot className="h-3.5 w-3.5 text-[hsl(var(--muted-foreground))]" />
  }
  if (fallback) return fallback
  if (value === "none") return <span className="text-[hsl(var(--muted-foreground))]">-</span>
  return null
}

function workspaceUserLabel(user: ProdUser): string {
  const userId = String(user.sub || "").trim()
  return String(user.name || user.preferred_username || user.email || userId).trim() || "用户"
}

function isSystemProdUser(user: ProdUser): boolean {
  return [user.sub, user.name, user.preferred_username, user.email]
    .map((value) => String(value || "").trim().toLowerCase())
    .some((value) => value === "system" || value === "system@bladeai.com")
}

function isCurrentProdUser(
  prodUser: ProdUser,
  currentUser: { id: string; username: string; display_name?: string | null } | null,
): boolean {
  if (!currentUser) return false
  const currentValues = new Set(
    [currentUser.id, currentUser.username, currentUser.display_name]
      .map((value) => String(value || "").trim().toLowerCase())
      .filter(Boolean),
  )
  return [prodUser.sub, prodUser.name, prodUser.preferred_username, prodUser.email]
    .map((value) => String(value || "").trim().toLowerCase())
    .some((value) => currentValues.has(value))
}

function WorkspaceUserAvatar({ label }: { label: string }) {
  const initial = label.trim().slice(0, 1).toUpperCase() || "用"
  return (
    <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary)/0.12)] text-[11px] font-semibold text-[hsl(var(--primary))]">
      {initial}
    </span>
  )
}

function CreateIssueMemberAvatar({ option }: { option?: CreateIssueAssigneeOption }) {
  const label = option?.label?.trim() || "未"
  const initial = label.slice(0, 1).toUpperCase()
  if (option?.avatarUrl) {
    return <img src={option.avatarUrl} alt={label} className="h-4 w-4 rounded-full object-cover" />
  }
  return (
    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[hsl(var(--muted))] text-[10px] font-medium text-[hsl(var(--muted-foreground))]">
      {initial}
    </span>
  )
}

function parseCreateIssueAssigneeValue(value: string): { type: IssueAssigneeType | ""; id: string } {
  const [rawType, ...idParts] = value.split(":")
  const id = idParts.join(":").trim()
  if ((rawType === "member" || rawType === "agent" || rawType === "squad") && id) {
    return { type: rawType, id }
  }
  return { type: "", id: "" }
}

function CreateIssuePriorityIcon({ priority }: { priority: string }) {
  if (priority === "none") {
    return <span className="w-4 text-center text-[hsl(var(--muted-foreground))]">-</span>
  }
  const color =
    priority === "urgent"
      ? "bg-red-500"
      : priority === "high"
        ? "bg-amber-500"
        : priority === "medium"
          ? "bg-amber-400"
          : "bg-sky-400"
  return (
    <span className="flex h-4 w-4 items-end gap-px">
      {[5, 8, 11, 14].map((height, index) => (
        <span
          key={height}
          className={`w-[3px] rounded-[1px] ${color} ${index > priorityLevel(priority) ? "opacity-25" : ""}`}
          style={{ height }}
        />
      ))}
    </span>
  )
}

function priorityLevel(priority: string): number {
  if (priority === "low") return 0
  if (priority === "medium") return 1
  if (priority === "high") return 2
  return 3
}

function parseDuplicateIssueError(message: string): DuplicateIssueNotice | null {
  if (!message.includes("Active duplicate issue exists")) return null
  const match = message.match(/Active duplicate issue exists:\s+([A-Z]+-\d+)\s+(.+?)\s+\(status:/)
  if (!match) return { title: "" }
  return {
    identifier: match[1],
    title: match[2]?.trim(),
  }
}

function findDuplicateIssue(
  issues: WorkspaceIssue[],
  duplicate: DuplicateIssueNotice,
): WorkspaceIssue | undefined {
  const identifier = duplicate.identifier?.toLowerCase()
  const title = duplicate.title?.trim().toLowerCase()
  return issues.find((issue) => {
    const issueIdentifier = String(issue.identifier ?? "").toLowerCase()
    const issueTitle = String(issue.title ?? "").trim().toLowerCase()
    return (!!identifier && issueIdentifier === identifier) || (!!title && issueTitle === title)
  })
}
