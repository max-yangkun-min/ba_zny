import type { ProdUserTokenStatus, UserWorkspace } from "@blade-hq/agent-kit/react"
import { prodSolutionApi } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"

export function ProdUserPage() {
  const [matchedWorkspace] = useRoute("/studio/prod_workspaces")
  const activeTab = matchedWorkspace ? "work" : "user"
  const [, setLocation] = useLocation()

  const usersQuery = useQuery({
    queryKey: ["prod-users", "list"],
    queryFn: () => prodSolutionApi.listProdUsers(),
  })

  const users = usersQuery.data ?? []
  const tokenStatusMutation = useMutation({
    mutationFn: () => prodSolutionApi.checkProdUserTokenStatus(users),
  })

  useEffect(() => {
    if (!users.length) return
    if (tokenStatusMutation.isPending || tokenStatusMutation.isSuccess) return
    tokenStatusMutation.mutate()
  }, [users, tokenStatusMutation])

  const tokenStatusByEmail = useMemo(() => {
    const map = new Map<string, ProdUserTokenStatus>()
    for (const item of tokenStatusMutation.data ?? []) {
      map.set((item.email ?? "").toLowerCase(), item)
    }
    return map
  }, [tokenStatusMutation.data])

  const [selectedEmail, setSelectedEmail] = useState("")
  useEffect(() => {
    if (selectedEmail) return
    const firstEmail = users.find((item) => (item.email ?? "").trim())?.email ?? ""
    if (firstEmail) setSelectedEmail(firstEmail)
  }, [users, selectedEmail])

  const workspacesQuery = useQuery({
    queryKey: ["prod-users", "workspaces", selectedEmail],
    queryFn: () => prodSolutionApi.listUserWorkspaces(selectedEmail),
    enabled: activeTab === "work" && !!selectedEmail,
  })
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState("")
  const workspaceItems = workspacesQuery.data ?? []
  useEffect(() => {
    if (!workspaceItems.length) {
      setSelectedWorkspaceId("")
      return
    }
    if (!selectedWorkspaceId || !workspaceItems.some((item) => item.id === selectedWorkspaceId)) {
      setSelectedWorkspaceId(String(workspaceItems[0]?.id ?? ""))
    }
  }, [workspaceItems, selectedWorkspaceId])

  const workspaceDetailQuery = useQuery({
    queryKey: ["prod-users", "workspace-detail", selectedEmail, selectedWorkspaceId],
    queryFn: () => prodSolutionApi.getUserWorkspace(selectedEmail, selectedWorkspaceId),
    enabled: activeTab === "work" && !!selectedEmail && !!selectedWorkspaceId,
  })
  const selectedWorkspace = useMemo(
    () => workspaceItems.find((item) => item.id === selectedWorkspaceId) ?? null,
    [workspaceItems, selectedWorkspaceId],
  )
  const workspaceIssuesQuery = useQuery({
    queryKey: ["prod-users", "workspace-issues", selectedEmail, selectedWorkspaceId],
    queryFn: () => prodSolutionApi.listWorkspaceIssues(selectedEmail, selectedWorkspaceId),
    enabled: activeTab === "work" && !!selectedEmail && !!selectedWorkspaceId,
  })

  const [issueDialogOpen, setIssueDialogOpen] = useState(false)
  const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false)
  const [workspaceName, setWorkspaceName] = useState("")
  const [workspaceDescription, setWorkspaceDescription] = useState("")
  const [issueTitle, setIssueTitle] = useState("")
  const [issueDescription, setIssueDescription] = useState("")
  const [issuePriority, setIssuePriority] = useState("high")
  const [issueStatus, setIssueStatus] = useState("backlog")
  const [issueAssigneeId, setIssueAssigneeId] = useState("")
  const [issueAssigneeName, setIssueAssigneeName] = useState("")
  const [issueProject, setIssueProject] = useState("")

  const workspaceAgentsQuery = useQuery({
    queryKey: ["prod-users", "workspace-agents", selectedEmail, selectedWorkspaceId, issueDialogOpen],
    queryFn: () => prodSolutionApi.listWorkspaceAgents(selectedEmail, selectedWorkspaceId),
    enabled: activeTab === "work" && issueDialogOpen && !!selectedEmail && !!selectedWorkspaceId,
  })
  const issueCreateMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.createWorkspaceIssue(selectedEmail, selectedWorkspaceId, {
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
        assignee_id: issueAssigneeId || undefined,
        assignee: issueAssigneeId ? undefined : issueAssigneeName || undefined,
        project: issueProject || undefined,
      }),
    onSuccess: () => {
      setIssueDialogOpen(false)
      setIssueTitle("")
      setIssueDescription("")
      setIssueAssigneeId("")
      setIssueAssigneeName("")
      setIssueProject("")
      workspaceIssuesQuery.refetch()
    },
  })
  const workspaceCreateMutation = useMutation({
    mutationFn: () =>
      prodSolutionApi.createUserWorkspace(selectedEmail, {
        name: workspaceName,
        description: workspaceDescription || undefined,
      }),
    onSuccess: (created) => {
      setWorkspaceDialogOpen(false)
      setWorkspaceName("")
      setWorkspaceDescription("")
      workspacesQuery.refetch()
      if (created.id) {
        setSelectedWorkspaceId(String(created.id))
      }
    },
  })

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey={activeTab}
        onGoSolution={() => setLocation("/studio/prod_solution")}
        onGoAgent={() => setLocation("/studio/prod_agents")}
        onGoUser={() => setLocation("/studio/prod_users")}
        onGoWork={() => setLocation("/studio/prod_workspaces")}
        onGoSkill={() => setLocation("/studio/prod_agents/skills")}
        onGoDesign={() => setLocation("/studio/prod_agents/design")}
      />
      <main className="flex-1 overflow-hidden">
        <div className="h-full overflow-auto p-5">
          <div className="mb-4 text-lg font-semibold">{activeTab === "work" ? "工作区" : "用户面板"}</div>
          {activeTab === "work" ? (
            <div className="grid h-full min-h-0 grid-cols-1 gap-0 lg:grid-cols-[280px_minmax(0,1fr)]">
              <div className="min-h-0 border-r border-[hsl(var(--border))] pr-3">
                <div className="mb-2 flex items-center justify-between">
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">当前用户</div>
                  <button
                    type="button"
                    className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
                    onClick={() => setWorkspaceDialogOpen(true)}
                  >
                    新增
                  </button>
                </div>
                <select
                  className="mb-3 w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-2 py-1.5 text-sm"
                  value={selectedEmail}
                  onChange={(e) => setSelectedEmail(e.target.value)}
                >
                  {users.map((item) => (
                    <option key={item.sub} value={item.email ?? ""}>
                      {(item.name || item.preferred_username || item.sub) + ` (${item.email || "-"})`}
                    </option>
                  ))}
                </select>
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
                        onClick={() => setSelectedWorkspaceId(item.id)}
                      >
                        <div className="font-medium">{item.name || item.id}</div>
                        <div className="text-[hsl(var(--muted-foreground))]">{item.slug || "-"}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="min-h-0 overflow-auto pl-3">
                {!selectedWorkspaceId ? (
                  <div className="text-sm text-[hsl(var(--muted-foreground))]">请选择一个工作区</div>
                ) : workspaceDetailQuery.isLoading ? (
                  <div className="text-sm text-[hsl(var(--muted-foreground))]">加载详情中...</div>
                ) : workspaceDetailQuery.isError ? (
                  <div className="text-sm text-red-500">{workspaceDetailQuery.error.message}</div>
                ) : (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="text-sm font-medium">{selectedWorkspace?.name || "工作区"}</div>
                      <button
                        type="button"
                        className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs text-[hsl(var(--primary-foreground))]"
                        onClick={() => setIssueDialogOpen(true)}
                      >
                        发布任务
                      </button>
                    </div>
                    <div className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
                      <div className="mb-2 text-sm font-medium">任务列表</div>
                      {workspaceIssuesQuery.isLoading ? (
                        <div className="text-xs text-[hsl(var(--muted-foreground))]">加载任务中...</div>
                      ) : workspaceIssuesQuery.isError ? (
                        <div className="text-xs text-red-500">{workspaceIssuesQuery.error.message}</div>
                      ) : (workspaceIssuesQuery.data ?? []).length === 0 ? (
                        <div className="text-xs text-[hsl(var(--muted-foreground))]">暂无任务</div>
                      ) : (
                        <div className="grid grid-cols-1 gap-2 xl:grid-cols-2">
                          {(workspaceIssuesQuery.data ?? []).map((item, idx) => {
                            const id = String(item.id ?? item.issue_id ?? "")
                            const title = String(item.title ?? "未命名任务")
                            const issueUrl = String(item.issue_url ?? "").trim()
                            const status = String(item.status ?? "-")
                            const priority = String(item.priority ?? "-")
                            const assignee = String(item.assignee ?? item.assignee_id ?? "-")
                            const description = String(item.description ?? "").trim()
                            const createdAt = String(item.created_at ?? "")
                            const updatedAt = String(item.updated_at ?? "")
                            return (
                              <div key={id || `${idx}-${title}`} className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--background))] p-3">
                                <div className="flex items-start justify-between gap-2">
                                  {issueUrl ? (
                                    <a
                                      href={issueUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-sm font-medium text-[hsl(var(--primary))] hover:underline"
                                    >
                                      {title}
                                    </a>
                                  ) : (
                                    <div className="text-sm font-medium">{title}</div>
                                  )}
                                  <span className="rounded bg-[hsl(var(--muted))] px-1.5 py-0.5 text-[10px] text-[hsl(var(--muted-foreground))]">
                                    {status}
                                  </span>
                                </div>
                                <div className="mt-2 flex flex-wrap gap-2 text-[10px] text-[hsl(var(--muted-foreground))]">
                                  <span className="rounded border border-[hsl(var(--border))] px-1.5 py-0.5">
                                    优先级：{priority}
                                  </span>
                                  <span className="rounded border border-[hsl(var(--border))] px-1.5 py-0.5">
                                    负责人：{assignee}
                                  </span>
                                </div>
                                {description ? (
                                  <div className="mt-2 line-clamp-3 whitespace-pre-wrap text-xs text-[hsl(var(--muted-foreground))]">
                                    {description}
                                  </div>
                                ) : null}
                                {id ? <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">ID：{id}</div> : null}
                                {(createdAt || updatedAt) ? (
                                  <div className="mt-1 text-[10px] text-[hsl(var(--muted-foreground))]">
                                    {createdAt ? `创建：${createdAt}` : ""}
                                    {createdAt && updatedAt ? " · " : ""}
                                    {updatedAt ? `更新：${updatedAt}` : ""}
                                  </div>
                                ) : null}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <>
              {usersQuery.isLoading ? (
                <div className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</div>
              ) : usersQuery.isError ? (
                <div className="text-sm text-red-500">{usersQuery.error.message}</div>
              ) : users.length === 0 ? (
                <div className="text-sm text-[hsl(var(--muted-foreground))]">暂无用户</div>
              ) : (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {users.map((item) => (
                    <div key={item.sub} className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3">
                      <div className="text-sm font-medium">{item.name || item.preferred_username || item.sub}</div>
                      <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">账号：{item.preferred_username || "-"}</div>
                      <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">邮箱：{item.email || "-"}</div>
                      <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">ID：{item.sub}</div>
                      <div className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
                        Token状态：
                        {(() => {
                          const status = tokenStatusByEmail.get((item.email ?? "").toLowerCase())
                          if (!status) {
                            return tokenStatusMutation.isPending ? "校验中..." : "未校验"
                          }
                          if (!status.ok) return `失败（${status.message}）`
                          return status.changed ? "已更新" : "正常"
                        })()}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </main>
      {issueDialogOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4">
          <div className="w-full max-w-2xl rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-xl">
            <div className="mb-3 text-base font-semibold">发布任务</div>
            <div className="space-y-3">
              <div>
                <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">标题（必填）</div>
                <input
                  value={issueTitle}
                  onChange={(e) => setIssueTitle(e.target.value)}
                  className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                  placeholder="例如：实现登录修复"
                />
              </div>
              <div>
                <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">描述</div>
                <textarea
                  value={issueDescription}
                  onChange={(e) => setIssueDescription(e.target.value)}
                  className="h-24 w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                  placeholder="复现步骤、验收标准等"
                />
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <div>
                  <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">优先级</div>
                  <select
                    value={issuePriority}
                    onChange={(e) => setIssuePriority(e.target.value)}
                    className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                  >
                    {["urgent", "high", "medium", "low", "none"].map((it) => (
                      <option key={it} value={it}>
                        {it}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">状态</div>
                  <select
                    value={issueStatus}
                    onChange={(e) => setIssueStatus(e.target.value)}
                    className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                  >
                    {["backlog", "todo", "in_progress", "in_review", "done", "blocked", "cancelled"].map((it) => (
                      <option key={it} value={it}>
                        {it}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">项目ID</div>
                  <input
                    value={issueProject}
                    onChange={(e) => setIssueProject(e.target.value)}
                    className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                    placeholder="可选"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div>
                  <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">分配给智能体（UUID）</div>
                  <select
                    value={issueAssigneeId}
                    onChange={(e) => {
                      setIssueAssigneeId(e.target.value)
                      if (e.target.value) setIssueAssigneeName("")
                    }}
                    className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm"
                  >
                    <option value="">不指定</option>
                    {(workspaceAgentsQuery.data ?? []).map((item) => {
                      const id = String(item.id ?? "")
                      const name = String(item.name ?? id)
                      if (!id) return null
                      return (
                        <option key={id} value={id}>
                          {name} ({id})
                        </option>
                      )
                    })}
                  </select>
                </div>
                <div>
                  <div className="mb-1 text-xs text-[hsl(var(--muted-foreground))]">或分配给成员名称</div>
                  <input
                    value={issueAssigneeName}
                    disabled={!!issueAssigneeId}
                    onChange={(e) => setIssueAssigneeName(e.target.value)}
                    className="w-full rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] px-2 py-1.5 text-sm disabled:opacity-60"
                    placeholder="例如：张三"
                  />
                </div>
              </div>
              {issueCreateMutation.isError ? (
                <div className="text-xs text-red-500">{issueCreateMutation.error.message}</div>
              ) : null}
              {issueCreateMutation.isSuccess ? (
                <div className="text-xs text-emerald-600">任务已创建</div>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="rounded border border-[hsl(var(--border))] px-3 py-1.5 text-xs"
                  onClick={() => setIssueDialogOpen(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={!issueTitle.trim() || issueCreateMutation.isPending}
                  className="rounded bg-[hsl(var(--primary))] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-60"
                  onClick={() => issueCreateMutation.mutate()}
                >
                  {issueCreateMutation.isPending ? "提交中..." : "发布任务"}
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
              {workspaceCreateMutation.isError ? (
                <div className="text-xs text-red-500">{workspaceCreateMutation.error.message}</div>
              ) : null}
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className="rounded border border-[hsl(var(--border))] px-3 py-1.5 text-xs"
                  onClick={() => setWorkspaceDialogOpen(false)}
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
    </div>
  )
}
