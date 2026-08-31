import type {
  IssueAssigneeType,
  ProdAgentRecord,
  ProdUser,
  UserWorkspace,
  WorkspaceIssue,
  WorkspaceMember,
} from "@/agent"
import { prodSolutionApi, useAuthStore } from "@/agent"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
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
  Plus,
  Settings2,
  UsersRound,
  X,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
const GENERAL_BLADEAI_AGENT_ID = "bladeai-general-assistant"

type DuplicateIssueNotice = {
  id?: string
  identifier?: string
  title?: string
}

type BucketedIssuesData = Array<readonly [string, { issues?: WorkspaceIssue[] }]>
type WorkspaceEditTab = "info" | "members" | "agents"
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
  const [workspaceAgentIds, setWorkspaceAgentIds] = useState<string[]>([])
  const [workspaceMemberSelectOpen, setWorkspaceMemberSelectOpen] = useState(false)
  const [workspaceAgentSelectOpen, setWorkspaceAgentSelectOpen] = useState(false)
  const [workspaceEditOpen, setWorkspaceEditOpen] = useState(false)
  const [workspaceEditTab, setWorkspaceEditTab] = useState<WorkspaceEditTab>("info")
  const [workspaceEditName, setWorkspaceEditName] = useState("")
  const [workspaceEditDescription, setWorkspaceEditDescription] = useState("")
  const [workspaceEditMemberSelectOpen, setWorkspaceEditMemberSelectOpen] = useState(false)
  const [workspaceEditAgentSelectOpen, setWorkspaceEditAgentSelectOpen] = useState(false)
  const workspaceMemberSelectRef = useRef<HTMLDivElement | null>(null)
  const workspaceAgentSelectRef = useRef<HTMLDivElement | null>(null)
  const workspaceEditMemberSelectRef = useRef<HTMLDivElement | null>(null)
  const workspaceEditAgentSelectRef = useRef<HTMLDivElement | null>(null)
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

  useEffect(() => {
    if (
      !workspaceMemberSelectOpen &&
      !workspaceAgentSelectOpen &&
      !workspaceEditMemberSelectOpen &&
      !workspaceEditAgentSelectOpen
    ) {
      return
    }
    const closeDropdownsOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (workspaceMemberSelectOpen && !workspaceMemberSelectRef.current?.contains(target)) {
        setWorkspaceMemberSelectOpen(false)
      }
      if (workspaceAgentSelectOpen && !workspaceAgentSelectRef.current?.contains(target)) {
        setWorkspaceAgentSelectOpen(false)
      }
      if (workspaceEditMemberSelectOpen && !workspaceEditMemberSelectRef.current?.contains(target)) {
        setWorkspaceEditMemberSelectOpen(false)
      }
      if (workspaceEditAgentSelectOpen && !workspaceEditAgentSelectRef.current?.contains(target)) {
        setWorkspaceEditAgentSelectOpen(false)
      }
    }
    document.addEventListener("pointerdown", closeDropdownsOnOutsidePointer)
    return () => {
      document.removeEventListener("pointerdown", closeDropdownsOnOutsidePointer)
    }
  }, [
    workspaceAgentSelectOpen,
    workspaceEditAgentSelectOpen,
    workspaceEditMemberSelectOpen,
    workspaceMemberSelectOpen,
  ])

  const workspaceAgentsQuery = useQuery({
    queryKey: ["prod-users", "workspace-agents", selectedWorkspaceId, issueDialogOpen, workspaceEditOpen],
    queryFn: () => prodSolutionApi.listWorkspaceAgents(selectedWorkspaceId),
    enabled: (issueDialogOpen || workspaceEditOpen) && !!selectedWorkspaceId,
  })
  const workspaceMembersQuery = useQuery({
    queryKey: ["prod-users", "workspace-members", selectedWorkspaceId, issueDialogOpen, workspaceEditOpen],
    queryFn: () => prodSolutionApi.listWorkspaceMembers(selectedWorkspaceId),
    enabled: (issueDialogOpen || workspaceEditOpen) && !!selectedWorkspaceId,
  })
  const prodUsersQuery = useQuery({
    queryKey: ["prod-users", "workspace-create-users", workspaceDialogOpen, workspaceEditOpen],
    queryFn: () => prodSolutionApi.listProdUsers(),
    enabled: workspaceDialogOpen || workspaceEditOpen,
  })
  const prodAgentsQuery = useQuery({
    queryKey: ["prod-agents", "workspace-connect-options", workspaceDialogOpen, workspaceEditOpen],
    queryFn: () => prodSolutionApi.listProdAgents(),
    enabled: workspaceDialogOpen || workspaceEditOpen,
  })
  useEffect(() => {
    if (!workspaceEditOpen || !selectedWorkspaceId) return
    setWorkspaceEditName(
      String(workspaceDetailQuery.data?.name || selectedWorkspace?.name || selectedWorkspaceId),
    )
    setWorkspaceEditDescription(
      String(workspaceDetailQuery.data?.description || selectedWorkspace?.description || ""),
    )
  }, [
    selectedWorkspace?.description,
    selectedWorkspace?.name,
    selectedWorkspaceId,
    workspaceDetailQuery.data,
    workspaceEditOpen,
  ])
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
        agent_ids: workspaceAgentIds,
      }),
    onSuccess: (created) => {
      setWorkspaceDialogOpen(false)
      setWorkspaceName("")
      setWorkspaceDescription("")
      setWorkspaceMemberUserIds([])
      setWorkspaceAgentIds([])
      workspacesQuery.refetch()
      if (created.id) {
        setSelectedWorkspaceId(String(created.id))
      }
      if (created.agent_connection_warning) {
        toast.warning(String(created.agent_connection_warning))
      }
    },
  })
  const workspaceAddMemberMutation = useMutation({
    mutationFn: (userId: string) =>
      prodSolutionApi.addWorkspaceMember(selectedWorkspaceId, {
        user_id: userId,
        role: "member",
      }),
    onSuccess: () => {
      setWorkspaceEditMemberSelectOpen(false)
      queryClient.invalidateQueries({
        queryKey: ["prod-users", "workspace-members", selectedWorkspaceId],
      })
      toast.success("已添加成员")
    },
    onError: (error) => {
      toast.error(error.message || "添加成员失败")
    },
  })
  const workspaceUpdateMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.updateUserWorkspace(selectedWorkspaceId, {
        name: workspaceEditName.trim(),
        description: workspaceEditDescription,
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(["prod-users", "workspace-detail", selectedWorkspaceId], updated)
      queryClient.invalidateQueries({ queryKey: ["prod-users", "workspaces"] })
      toast.success("工作区信息已更新")
    },
    onError: (error) => {
      toast.error(error.message || "更新工作区失败")
    },
  })
  const workspaceConnectAgentMutation = useMutation({
    mutationFn: (agentId: string) =>
      prodSolutionApi.connectWorkspaceAgent(selectedWorkspaceId, {
        agent_id: agentId,
      }),
    onSuccess: () => {
      setWorkspaceEditAgentSelectOpen(false)
      queryClient.invalidateQueries({
        queryKey: ["prod-users", "workspace-agents", selectedWorkspaceId],
      })
      toast.success("已连接智能体")
    },
    onError: (error) => {
      toast.error(error.message || "连接失败，请稍后手动连接")
    },
  })
  const workspaceRemoveMemberMutation = useMutation({
    mutationFn: (userId: string) => prodSolutionApi.removeWorkspaceMember(selectedWorkspaceId, userId),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["prod-users", "workspace-members", selectedWorkspaceId],
      })
      queryClient.invalidateQueries({ queryKey: ["prod-users", "workspaces"] })
      toast.success("已移除成员")
    },
    onError: (error) => {
      toast.error(error.message || "移除成员失败")
    },
  })
  const workspaceRemoveAgentMutation = useMutation({
    mutationFn: (agentId: string) => prodSolutionApi.removeWorkspaceAgent(selectedWorkspaceId, agentId),
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["prod-users", "workspace-agents", selectedWorkspaceId],
      })
      toast.success("已移除智能体")
    },
    onError: (error) => {
      toast.error(error.message || "移除智能体失败")
    },
  })
  const prodUsers = prodUsersQuery.data ?? []
  const workspaceMembers = workspaceMembersQuery.data ?? []
  const workspaceAgents = workspaceAgentsQuery.data ?? []
  const prodAgents = prodAgentsQuery.data ?? []
  const selectedWorkspaceMemberIds = useMemo(
    () => new Set(workspaceMemberUserIds),
    [workspaceMemberUserIds],
  )
  const selectedWorkspaceAgentIds = useMemo(
    () => new Set(workspaceAgentIds),
    [workspaceAgentIds],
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
  const selectedWorkspaceAgents = useMemo(
    () =>
      prodAgents.filter((agent) => {
        const agentId = prodAgentConnectId(agent)
        return isConnectableProdAgent(agent) && selectedWorkspaceAgentIds.has(agentId)
      }),
    [prodAgents, selectedWorkspaceAgentIds],
  )
  const availableWorkspaceAgents = useMemo(
    () =>
      prodAgents.filter((agent) => {
        const agentId = prodAgentConnectId(agent)
        return isConnectableProdAgent(agent) && agentId && !selectedWorkspaceAgentIds.has(agentId)
      }),
    [prodAgents, selectedWorkspaceAgentIds],
  )
  const availableWorkspaceEditMembers = useMemo(
    () =>
      prodUsers.filter((user) => {
        return (
          !isSystemProdUser(user) &&
          !isCurrentProdUser(user, currentUser) &&
          !isProdUserInWorkspaceMembers(user, workspaceMembers)
        )
      }),
    [currentUser, prodUsers, workspaceMembers],
  )
  const availableWorkspaceEditAgents = useMemo(() => {
    return prodAgents.filter((agent) => {
      const agentId = prodAgentConnectId(agent)
      return isConnectableProdAgent(agent) && agentId && !isProdAgentConnectedToWorkspace(agent, workspaceAgents)
    })
  }, [prodAgents, workspaceAgents])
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
  const addWorkspaceAgent = useCallback((agentId: string) => {
    const normalizedAgentId = agentId.trim()
    if (!normalizedAgentId) return
    setWorkspaceAgentIds((current) =>
      current.includes(normalizedAgentId) ? current : [...current, normalizedAgentId],
    )
    setWorkspaceAgentSelectOpen(false)
  }, [])
  const removeWorkspaceAgent = useCallback((agentId: string) => {
    setWorkspaceAgentIds((current) => current.filter((item) => item !== agentId))
  }, [])
  const closeWorkspaceDialog = useCallback(() => {
    setWorkspaceDialogOpen(false)
    setWorkspaceMemberUserIds([])
    setWorkspaceAgentIds([])
    setWorkspaceMemberSelectOpen(false)
    setWorkspaceAgentSelectOpen(false)
  }, [])
  const closeWorkspaceEdit = useCallback(() => {
    setWorkspaceEditOpen(false)
    setWorkspaceEditMemberSelectOpen(false)
    setWorkspaceEditAgentSelectOpen(false)
    setWorkspaceEditTab("info")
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
                    <div
                      key={item.id}
                      className={`w-full rounded border px-2 py-1.5 text-left text-xs ${
                        selectedWorkspaceId === item.id
                          ? "border-[hsl(var(--primary))] bg-[hsl(var(--muted)/0.3)]"
                          : "border-[hsl(var(--border))]"
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        <button
                          type="button"
                          className="min-w-0 flex-1 text-left"
                          onClick={() => {
                            setSelectedWorkspaceId(item.id)
                            setLocation("/studio/prod_workspaces")
                          }}
                        >
                          <div className="truncate font-medium">{item.name || item.id}</div>
                          <div className="truncate text-[hsl(var(--muted-foreground))]">{item.slug || "-"}</div>
                        </button>
                        {canEditWorkspace(item) ? (
                          <button
                            type="button"
                            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                            onClick={() => {
                              setSelectedWorkspaceId(item.id)
                              setWorkspaceEditTab("info")
                              setWorkspaceEditOpen(true)
                            }}
                            title="编辑工作区"
                            aria-label="编辑工作区"
                          >
                            <Settings2 className="h-3.5 w-3.5" />
                          </button>
                        ) : null}
                      </div>
                    </div>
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
      <Dialog open={issueDialogOpen} onOpenChange={setIssueDialogOpen}>
        <DialogContent
          showCloseButton={false}
          className={`flex w-full flex-col gap-0 overflow-visible rounded-[14px] p-0 transition-all duration-300 ${
            issueDialogExpanded ? "h-5/6 max-w-4xl" : "h-96 max-w-2xl"
          }`}
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
            <DialogTitle className="sr-only">手动创建 issue</DialogTitle>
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
        </DialogContent>
      </Dialog>
      <Dialog open={workspaceDialogOpen} onOpenChange={(open) => { if (!open) closeWorkspaceDialog() }}>
        <DialogContent
          className="w-full max-w-6xl gap-0 p-4"
          onEscapeKeyDown={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
        >
            <DialogTitle className="mb-3 text-base font-semibold">新增工作区</DialogTitle>
            <div className="space-y-3">
              <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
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
                      className="h-44 w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                      placeholder="工作区用途说明"
                    />
                  </div>
                </div>
                <div className="grid min-w-0 gap-3 md:grid-cols-2">
                  <section className="min-w-0">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <div className="text-sm font-medium">人员</div>
                      <div ref={workspaceMemberSelectRef} className="relative">
                        <button
                          type="button"
                          disabled={prodUsersQuery.isLoading || prodUsersQuery.isError}
                          className="inline-flex h-7 items-center gap-1 rounded border border-[hsl(var(--border))] px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60"
                          onClick={() => setWorkspaceMemberSelectOpen((value) => !value)}
                        >
                          <Plus className="h-3 w-3" />
                          添加人员
                        </button>
                        {workspaceMemberSelectOpen ? (
                          <div className="absolute right-0 top-8 z-10 max-h-56 w-64 overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-lg">
                            {availableWorkspaceMembers.length ? (
                              availableWorkspaceMembers.map((user: ProdUser) => {
                                const userId = String(user.sub || "").trim()
                                const label = workspaceUserLabel(user)
                                return (
                                  <button
                                    key={userId}
                                    type="button"
                                    className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--accent)/0.65)]"
                                    onClick={() => addWorkspaceMember(userId)}
                                  >
                                    <WorkspaceUserAvatar label={label} size="sm" />
                                    <span className="min-w-0 flex-1">
                                      <span className="block truncate font-medium">{label}</span>
                                      <span className="block truncate text-[11px] text-[hsl(var(--muted-foreground))]">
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
                    </div>
                    <div className="space-y-2">
                      {prodUsersQuery.isError ? (
                        <div className="text-xs text-red-500">{prodUsersQuery.error.message}</div>
                      ) : null}
                      {selectedWorkspaceMembers.length ? (
                        <div className="grid grid-cols-2 gap-1.5">
                          {selectedWorkspaceMembers.map((user: ProdUser) => {
                            const userId = String(user.sub || "").trim()
                            const label = workspaceUserLabel(user)
                            return (
                              <div
                                key={userId}
                                className="flex min-w-0 items-center gap-1.5 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1"
                              >
                                <WorkspaceUserAvatar label={label} size="sm" />
                                <span className="min-w-0 flex-1 truncate text-xs">{label}</span>
                                <button
                                  type="button"
                                  className="rounded-full p-0.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                                  onClick={() => removeWorkspaceMember(userId)}
                                  title="移除"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            )
                          })}
                        </div>
                      ) : null}
                    </div>
                  </section>

                  <section className="min-w-0">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <div className="text-sm font-medium">参与的智能体</div>
                      <div ref={workspaceAgentSelectRef} className="relative">
                        <button
                          type="button"
                          disabled={prodAgentsQuery.isLoading || prodAgentsQuery.isError}
                          className="inline-flex h-7 items-center gap-1 rounded border border-[hsl(var(--border))] px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60"
                          onClick={() => setWorkspaceAgentSelectOpen((value) => !value)}
                        >
                          <Plus className="h-3 w-3" />
                          添加智能体
                        </button>
                        {workspaceAgentSelectOpen ? (
                          <div className="absolute right-0 top-8 z-10 max-h-56 w-72 overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-lg">
                            {availableWorkspaceAgents.length ? (
                              availableWorkspaceAgents.map((agent: ProdAgentRecord) => {
                                const agentId = prodAgentConnectId(agent)
                                return (
                                  <button
                                    key={agent.id}
                                    type="button"
                                    className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--accent)/0.65)]"
                                    onClick={() => addWorkspaceAgent(agentId)}
                                  >
                                    <Bot className="h-4 w-4 shrink-0 text-[hsl(var(--muted-foreground))]" />
                                    <span className="min-w-0 flex-1">
                                      <span className="block truncate font-medium">{agent.name}</span>
                                      <span className="block truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                                        {agentId}
                                      </span>
                                    </span>
                                  </button>
                                )
                              })
                            ) : (
                              <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                                暂无可选智能体
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                    </div>
                    <div className="space-y-2">
                      {prodAgentsQuery.isError ? (
                        <div className="text-xs text-red-500">{prodAgentsQuery.error.message}</div>
                      ) : null}
                      {selectedWorkspaceAgents.length ? (
                        <div className="grid grid-cols-2 gap-1.5">
                          {selectedWorkspaceAgents.map((agent: ProdAgentRecord) => {
                            const agentId = prodAgentConnectId(agent)
                            return (
                              <div
                                key={agent.id}
                                className="flex min-w-0 items-center gap-1.5 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1"
                              >
                                <Bot className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--muted-foreground))]" />
                                <span className="min-w-0 flex-1 truncate text-xs">{agent.name || agentId}</span>
                                <button
                                  type="button"
                                  className="rounded-full p-0.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))]"
                                  onClick={() => removeWorkspaceAgent(agentId)}
                                  title="移除"
                                >
                                  <X className="h-3 w-3" />
                                </button>
                              </div>
                            )
                          })}
                        </div>
                      ) : null}
                    </div>
                  </section>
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
                  className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-[hsl(var(--primary-foreground))] disabled:opacity-60"
                  onClick={() => workspaceCreateMutation.mutate()}
                >
                  {workspaceCreateMutation.isPending ? "创建中..." : "确认创建"}
                </button>
              </div>
            </div>
        </DialogContent>
      </Dialog>
      {workspaceEditOpen && selectedWorkspaceId ? (
        <div className="fixed inset-y-0 right-0 left-[calc(9rem+240px)] z-50 flex flex-col border-l border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-2xl max-lg:left-0">
          <div className="flex shrink-0 items-center justify-between border-b border-[hsl(var(--border))] px-5 py-4">
            <div>
              <div className="text-base font-semibold">编辑工作区</div>
              <div className="mt-0.5 text-xs text-[hsl(var(--muted-foreground))]">
                {selectedWorkspace?.slug || selectedWorkspaceId}
              </div>
            </div>
            <button
              type="button"
              className="rounded-sm p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent)/0.7)] hover:text-[hsl(var(--foreground))]"
              onClick={closeWorkspaceEdit}
              title="关闭"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            <div className="mb-4 inline-flex items-center rounded border border-[hsl(var(--border))] p-0.5 text-xs">
              {[
                ["info", "基本信息"],
                ["members", "人员"],
                ["agents", "智能体"],
              ].map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`rounded px-2 py-1 ${
                    workspaceEditTab === value
                      ? "bg-[hsl(var(--muted))] text-[hsl(var(--foreground))]"
                      : "text-[hsl(var(--muted-foreground))]"
                  }`}
                  onClick={() => setWorkspaceEditTab(value as WorkspaceEditTab)}
                >
                  {label}
                </button>
              ))}
            </div>

            {workspaceEditTab === "info" ? (
              <section>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div className="text-sm font-medium">基本信息</div>
                  <button
                    type="button"
                    disabled={!workspaceEditName.trim() || workspaceUpdateMutation.isPending}
                    className="inline-flex h-7 items-center rounded bg-[hsl(var(--primary))] px-3 text-xs font-medium text-[hsl(var(--primary-foreground))] disabled:cursor-not-allowed disabled:opacity-60"
                    onClick={() => workspaceUpdateMutation.mutate()}
                  >
                    {workspaceUpdateMutation.isPending ? "保存中..." : "保存"}
                  </button>
                </div>
                <div className="grid grid-cols-1 gap-3">
                  <div>
                    <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">名称</div>
                    <input
                      value={workspaceEditName}
                      onChange={(event) => setWorkspaceEditName(event.target.value)}
                      className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:border-[hsl(var(--primary))]"
                      placeholder="工作区名称"
                    />
                  </div>
                  <div>
                    <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">描述</div>
                    <textarea
                      value={workspaceEditDescription}
                      onChange={(event) => setWorkspaceEditDescription(event.target.value)}
                      className="min-h-32 w-full resize-y rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-3 py-2 text-sm outline-none focus:border-[hsl(var(--primary))]"
                      placeholder="工作区用途说明"
                    />
                  </div>
                </div>
              </section>
            ) : null}

            {workspaceEditTab === "members" ? (
              <section className="min-w-0">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="text-sm font-medium">人员</div>
                  <div ref={workspaceEditMemberSelectRef} className="relative">
                    <button
                      type="button"
                      className="inline-flex h-7 items-center gap-1 rounded border border-[hsl(var(--border))] px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60"
                      disabled={prodUsersQuery.isLoading || workspaceAddMemberMutation.isPending}
                      onClick={() => setWorkspaceEditMemberSelectOpen((value) => !value)}
                    >
                      <Plus className="h-3 w-3" />
                      添加人员
                    </button>
                    {workspaceEditMemberSelectOpen ? (
                      <div className="absolute right-0 top-8 z-20 max-h-56 w-64 overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-lg">
                        {availableWorkspaceEditMembers.length ? (
                          availableWorkspaceEditMembers.map((user: ProdUser) => {
                            const userId = String(user.sub || "").trim()
                            const label = workspaceUserLabel(user)
                            return (
                              <button
                                key={userId}
                                type="button"
                                className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--accent)/0.65)]"
                                onClick={() => workspaceAddMemberMutation.mutate(userId)}
                              >
                                <WorkspaceUserAvatar label={label} size="sm" />
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate font-medium">{label}</span>
                                  <span className="block truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                                    {user.email || user.preferred_username || userId}
                                  </span>
                                </span>
                              </button>
                            )
                          })
                        ) : (
                          <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                            暂无可添加人员
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>
                {workspaceMembersQuery.isLoading ? (
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">加载人员中...</div>
                ) : workspaceMembersQuery.isError ? (
                  <div className="text-xs text-red-500">{workspaceMembersQuery.error.message}</div>
                ) : workspaceMembers.length ? (
                  <div className="grid grid-cols-3 gap-1.5">
                    {workspaceMembers.map((member) => {
                      const label = workspaceMemberLabel(member)
                      const id = workspaceMemberId(member) || label
                      return (
                        <div
                          key={id}
                          className="group min-w-0 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <WorkspaceUserAvatar label={label} size="sm" />
                            <div className="min-w-0 flex-1 truncate text-xs font-medium">{label}</div>
                            <button
                              type="button"
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[hsl(var(--muted-foreground))] opacity-0 hover:bg-[hsl(var(--muted))] hover:text-red-600 focus:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
                              disabled={!workspaceMemberId(member) || workspaceRemoveMemberMutation.isPending}
                              title="移除成员"
                              onClick={() => workspaceRemoveMemberMutation.mutate(workspaceMemberId(member))}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                          <div className="mt-1 truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                            {member.email || id}
                          </div>
                          <span className="mt-1 inline-flex rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[11px] text-[hsl(var(--muted-foreground))]">
                            {member.role || "member"}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无人员</div>
                )}
              </section>
            ) : null}

            {workspaceEditTab === "agents" ? (
              <section className="min-w-0">
                <div className="mb-1.5 flex items-center justify-between gap-2">
                  <div className="text-sm font-medium">参与的智能体</div>
                  <div ref={workspaceEditAgentSelectRef} className="relative">
                    <button
                      type="button"
                      className="inline-flex h-7 items-center gap-1 rounded border border-[hsl(var(--border))] px-2 text-xs disabled:cursor-not-allowed disabled:opacity-60"
                      disabled={prodAgentsQuery.isLoading || workspaceConnectAgentMutation.isPending}
                      onClick={() => setWorkspaceEditAgentSelectOpen((value) => !value)}
                    >
                      <Plus className="h-3 w-3" />
                      连接智能体
                    </button>
                    {workspaceEditAgentSelectOpen ? (
                      <div className="absolute right-0 top-8 z-20 max-h-56 w-72 overflow-y-auto rounded-md border border-[hsl(var(--border))] bg-[hsl(var(--popover))] py-1 shadow-lg">
                        {availableWorkspaceEditAgents.length ? (
                          availableWorkspaceEditAgents.map((agent: ProdAgentRecord) => {
                            const agentId = prodAgentConnectId(agent)
                            return (
                              <button
                                key={agent.id}
                                type="button"
                                className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs hover:bg-[hsl(var(--accent)/0.65)]"
                                onClick={() => workspaceConnectAgentMutation.mutate(agentId)}
                              >
                                <Bot className="h-4 w-4 shrink-0 text-[hsl(var(--muted-foreground))]" />
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate font-medium">{agent.name}</span>
                                  <span className="block truncate text-[11px] text-[hsl(var(--muted-foreground))]">
                                    {agentId}
                                  </span>
                                </span>
                              </button>
                            )
                          })
                        ) : (
                          <div className="px-3 py-2 text-xs text-[hsl(var(--muted-foreground))]">
                            暂无可连接智能体
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>
                {workspaceAgentsQuery.isLoading ? (
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">加载智能体中...</div>
                ) : workspaceAgentsQuery.isError ? (
                  <div className="text-xs text-red-500">{workspaceAgentsQuery.error.message}</div>
                ) : workspaceAgents.length ? (
                  <div className="grid grid-cols-3 gap-1.5">
                    {workspaceAgents.map((agent) => {
                      const id = workspaceAgentId(agent) || String(agent.name || "agent")
                      const label = workspaceAgentLabel(agent)
                      return (
                        <div
                          key={id}
                          className="group min-w-0 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5"
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <Bot className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--muted-foreground))]" />
                            <div className="min-w-0 flex-1 truncate text-xs font-medium">{label}</div>
                            <button
                              type="button"
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[hsl(var(--muted-foreground))] opacity-0 hover:bg-[hsl(var(--muted))] hover:text-red-600 focus:opacity-100 group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
                              disabled={!workspaceAgentId(agent) || workspaceRemoveAgentMutation.isPending}
                              title="移除智能体"
                              onClick={() => workspaceRemoveAgentMutation.mutate(workspaceAgentId(agent))}
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </div>
                          <div className="mt-1 truncate text-[11px] text-[hsl(var(--muted-foreground))]">{id}</div>
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无参与智能体</div>
                )}
              </section>
            ) : null}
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

function workspaceMemberLabel(member: WorkspaceMember): string {
  const id = String(member.user_id || member.id || "").trim()
  return String(member.name || member.email || id).trim() || "成员"
}

function workspaceMemberId(member: WorkspaceMember): string {
  return String(member.user_id || member.id || "").trim()
}

function isProdUserInWorkspaceMembers(user: ProdUser, members: WorkspaceMember[]): boolean {
  const values = new Set(
    [user.sub, user.email, user.name, user.preferred_username]
      .map((value) => String(value || "").trim().toLowerCase())
      .filter(Boolean),
  )
  return members.some((member) => {
    return [member.user_id, member.id, member.email, member.name]
      .map((value) => String(value || "").trim().toLowerCase())
      .some((value) => values.has(value))
  })
}

function workspaceAgentId(agent: Record<string, unknown>): string {
  return String(agent.id || agent.agent_id || agent.agentId || "").trim()
}

function workspaceAgentLabel(agent: Record<string, unknown>): string {
  const id = workspaceAgentId(agent)
  return String(agent.name || agent.display_name || agent.displayName || id).trim() || "智能体"
}

function prodAgentConnectId(agent: ProdAgentRecord): string {
  return String(agent.id).trim()
}

function isConnectableProdAgent(agent: ProdAgentRecord): boolean {
  if (isGeneralProdAgent(agent)) {
    return true
  }
  return Boolean(
    String(agent.solution_id || "").trim() &&
      String(agent.biz_role_id || "").trim() &&
      String(agent.runtime_provider || "").trim(),
  )
}

function isGeneralProdAgent(agent: ProdAgentRecord): boolean {
  const flags = agent as ProdAgentRecord & {
    immutable?: boolean
    is_general_assistant?: boolean
  }
  return Boolean(flags.is_general_assistant || agent.id === GENERAL_BLADEAI_AGENT_ID)
}

function workspaceAgentCustomEnv(agent: Record<string, unknown>): Record<string, string> {
  const raw = agent.custom_env ?? agent.customEnv ?? agent.env
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return Object.fromEntries(
      Object.entries(raw).map(([key, value]) => [key, String(value ?? "")]),
    )
  }
  return {}
}

function isProdAgentConnectedToWorkspace(
  prodAgent: ProdAgentRecord,
  workspaceAgents: Array<Record<string, unknown>>,
): boolean {
  const solutionId = String(prodAgent.solution_id || "").trim()
  const bizRoleId = String(prodAgent.biz_role_id || "").trim()
  if (isGeneralProdAgent(prodAgent)) {
    return workspaceAgents.some((agent) => {
      const env = workspaceAgentCustomEnv(agent)
      return String(agent.name || "").trim() === "bladeai" && Object.keys(env).length === 0
    })
  }
  if (!solutionId || !bizRoleId) return false
  return workspaceAgents.some((agent) => {
    const env = workspaceAgentCustomEnv(agent)
    return env.BLADEAI_SOLUTION_ID === solutionId && env.BLADEAI_BIZ_ROLE_ID === bizRoleId
  })
}

function canEditWorkspace(workspace: UserWorkspace): boolean {
  const role = String(workspace.role || "").trim().toLowerCase()
  return role === "owner" || role === "system"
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

function WorkspaceUserAvatar({ label, size = "md" }: { label: string; size?: "sm" | "md" }) {
  const initial = label.trim().slice(0, 1).toUpperCase() || "用"
  const sizeClass = size === "sm" ? "h-5 w-5 text-[10px]" : "h-6 w-6 text-[11px]"
  return (
    <span className={`inline-flex shrink-0 items-center justify-center rounded-full bg-[hsl(var(--primary)/0.12)] font-semibold text-[hsl(var(--primary))] ${sizeClass}`}>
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
