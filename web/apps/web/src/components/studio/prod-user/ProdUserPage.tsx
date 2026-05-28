import type { ProdUserTokenStatus } from "@blade-hq/agent-kit/react"
import { prodSolutionApi } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery } from "@tanstack/react-query"
import { useEffect, useMemo } from "react"
import { useLocation } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"

export function ProdUserPage() {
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

  return (
    <div className="studio flex h-screen bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
      <StudioSharedSidebar
        activeKey="user"
        onGoSolution={() => setLocation("/studio/prod_solution")}
        onGoAgent={() => setLocation("/studio/prod_agents")}
        onGoUser={() => setLocation("/studio/prod_users")}
        onGoWork={() => setLocation("/studio/prod_workspaces")}
        onGoSkill={() => setLocation("/studio/prod_agents/skills")}
        onGoDesign={() => setLocation("/studio/prod_agents/design")}
      />
      <main className="flex-1 overflow-hidden">
        <div className="h-full overflow-auto p-5">
          <div className="mb-4 text-lg font-semibold">用户面板</div>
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
        </div>
      </main>
    </div>
  )
}
