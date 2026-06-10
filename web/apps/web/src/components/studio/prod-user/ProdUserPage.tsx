import type { ProdUser, ProdUserTokenStatus } from "@blade-hq/agent-kit/react"
import { prodSolutionApi } from "@blade-hq/agent-kit/react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useEffect, useState } from "react"
import { useLocation } from "wouter"
import { StudioSharedSidebar } from "../StudioSharedSidebar"

export function ProdUserPage() {
  const [, setLocation] = useLocation()
  const queryClient = useQueryClient()
  const [tokenStatusByEmail, setTokenStatusByEmail] = useState<Map<string, ProdUserTokenStatus>>(
    () => new Map(),
  )

  const usersQuery = useQuery({
    queryKey: ["prod-users", "list"],
    queryFn: () => prodSolutionApi.listProdUsers(),
  })

  const users = usersQuery.data ?? []
  const tokenStatusMutation = useMutation({
    mutationFn: () => prodSolutionApi.checkProdUserTokenStatus(users),
    onSuccess: (items) => {
      setTokenStatusByEmail(new Map(items.map((item) => [(item.email ?? "").toLowerCase(), item])))
    },
  })
  const refreshTokenMutation = useMutation({
    mutationFn: (user: ProdUser) => prodSolutionApi.refreshProdUserToken(user),
    onSuccess: (status) => {
      setTokenStatusByEmail((current) => {
        const next = new Map(current)
        next.set((status.email ?? "").toLowerCase(), status)
        return next
      })
      void queryClient.invalidateQueries({ queryKey: ["prod-users", "list"] })
    },
  })

  useEffect(() => {
    if (!users.length) return
    if (tokenStatusMutation.isPending || tokenStatusMutation.isSuccess) return
    tokenStatusMutation.mutate()
  }, [users, tokenStatusMutation])

  const refreshingEmail = (refreshTokenMutation.variables?.email ?? "").toLowerCase()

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
        onGoLLM={() => setLocation("/studio/llm-observation")}
      />
      <main className="flex-1 overflow-hidden">
        <div className="h-full overflow-auto p-5">
          <div className="mb-4 text-lg font-semibold">用户</div>
          {usersQuery.isLoading ? (
            <div className="text-sm text-[hsl(var(--muted-foreground))]">加载中...</div>
          ) : usersQuery.isError ? (
            <div className="text-sm text-red-500">{usersQuery.error.message}</div>
          ) : users.length === 0 ? (
            <div className="text-sm text-[hsl(var(--muted-foreground))]">暂无用户</div>
          ) : (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
              {users.map((item) => {
                const email = (item.email ?? "").toLowerCase()
                const status = tokenStatusByEmail.get(email)
                const isSystemUser = isSystemProdUser(item)
                const needsRepair = Boolean(status && !status.ok)
                const canRefresh = isSystemUser || needsRepair
                const isRefreshing = refreshTokenMutation.isPending && refreshingEmail === email
                return (
                  <div
                    key={item.sub}
                    className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 text-sm font-medium">
                        {item.name || item.preferred_username || item.sub}
                      </div>
                      {canRefresh ? (
                        <button
                          type="button"
                          className="shrink-0 rounded-md border border-[hsl(var(--border))] px-2 py-1 text-xs hover:bg-[hsl(var(--accent))] disabled:opacity-50"
                          disabled={isRefreshing}
                          onClick={() => refreshTokenMutation.mutate(item)}
                        >
                          {isRefreshing ? "处理中..." : isSystemUser ? "刷新Token" : "修复"}
                        </button>
                      ) : null}
                    </div>
                    <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                      账号：{item.preferred_username || "-"}
                    </div>
                    <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                      邮箱：{item.email || "-"}
                    </div>
                    <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">ID：{item.sub}</div>
                    <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                      当前Token：{status?.token_prefix || "-"}
                    </div>
                    <div className="mt-2 text-xs text-[hsl(var(--muted-foreground))]">
                      Token状态：
                      {(() => {
                        if (!status) {
                          return tokenStatusMutation.isPending ? "校验中..." : "未校验"
                        }
                        if (!status.ok) return `失败（${status.message}）`
                        return status.changed ? "已更新" : "正常"
                      })()}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </main>
    </div>
  )
}

function isSystemProdUser(user: ProdUser): boolean {
  return [user.sub, user.name, user.preferred_username, user.email]
    .map((value) => String(value || "").trim().toLowerCase())
    .some((value) => value === "system" || value === "system@bladeai.com")
}
