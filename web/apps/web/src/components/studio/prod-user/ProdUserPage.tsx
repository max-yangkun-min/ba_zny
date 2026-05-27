import type { ProdUserTokenStatus, UserWorkspace } from "@blade-hq/agent-kit/react"
import { prodSolutionApi } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useEffect, useMemo, useState } from "react"
import { useLocation, useRoute } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"

export function ProdUserPage() {
  const [matchedWorkspace] = useRoute("/studio/prod_users/workspaces")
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

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey={activeTab}
        onGoSolution={() => setLocation("/studio/prod_solution")}
        onGoAgent={() => setLocation("/studio/prod_agents")}
        onGoUser={() => setLocation("/studio/prod_users")}
        onGoWork={() => setLocation("/studio/prod_users/workspaces")}
        onGoSkill={() => setLocation("/studio/prod_agents/skills")}
        onGoDesign={() => setLocation("/studio/prod_agents/design")}
      />
      <main className="flex-1 overflow-hidden">
        <div className="h-full overflow-auto p-5">
          <div className="mb-4 text-lg font-semibold">{activeTab === "work" ? "工作区" : "用户面板"}</div>
          {activeTab === "work" ? (
            <div className="grid h-full min-h-0 grid-cols-1 gap-0 lg:grid-cols-[280px_minmax(0,1fr)]">
              <div className="min-h-0 border-r border-[hsl(var(--border))] pr-3">
                <div className="mb-2 text-xs text-[hsl(var(--muted-foreground))]">当前用户</div>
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
                  <pre className="rounded border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3 text-xs whitespace-pre-wrap break-all">
                    {JSON.stringify(workspaceDetailQuery.data ?? {}, null, 2)}
                  </pre>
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
    </div>
  )
}
