import { apiFetch, sessionsApi, solutionsApi } from "@/agent"
import { useEffect, useState } from "react"
import { Redirect, useParams, useSearch } from "wouter"
import { solutionIdFromRoute, solutionRouteSegment } from "@/lib/solution-route"

/**
 * 深链:`/open-solution/:solutionId` 或 `/open-solution?id=<org>/<name>`
 *  —— 给一个 solution 标识就「读取 Hub 最新元数据 + 建会话 + 进对话页」。
 *
 * 用于外部入口(如 blade-os 桌面上「界面+skill」方案的图标)直接打开某 solution 的
 * 对话页:
 *  - 本地标识 `:solutionId` 只用于 BA 内置方案;
 *  - 远端标识 `?id=<org>/<name>` 先临时读取 Hub 最新元数据，再用完整坐标建会话。
 * 成功后重定向 /sol/:id/sess/:sessionId(SolutionShell 按 layout_type 渲染)。
 */
type EnsuredSolution = {
  solutionId: string
  registryId: string
  roles: Array<{ id: string }>
}

async function ensureFromRegistry(registryId: string): Promise<EnsuredSolution> {
  const { solution_id, registry_id, roles } = await apiFetch<{
    solution_id: string
    registry_id: string
    roles: Array<{ id: string }>
  }>(
    "/api/solutions/ensure-from-registry",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ registry_id: registryId }),
    },
  )
  return { solutionId: solution_id, registryId: registry_id, roles }
}

async function createSessionFor(
  solutionId: string,
  createSolutionId = solutionId,
  prefetchedRoles?: Array<{ id: string }>,
): Promise<string> {
  // 选默认角色:多角色取第一个非 default,否则 default / 首个 / null(服务端默认)。
  let bizRoleId: string | null = null
  try {
    const roles = prefetchedRoles ?? (await solutionsApi.fetchSolutionBizRoles(solutionId))
    const selectable = roles.filter((r) => r.id !== "default")
    bizRoleId = selectable[0]?.id ?? roles[0]?.id ?? null
  } catch {
    /* 取不到角色就用 null,服务端按默认角色建会话 */
  }
  const { session_id } = await sessionsApi.createSessionWithRequest({
    solution_id: createSolutionId,
    biz_role_id: bizRoleId,
  })
  return session_id
}

export function OpenSolutionRoute() {
  const { solutionId: pathId } = useParams<{ solutionId?: string }>()
  const search = useSearch()
  const queryId = new URLSearchParams(search).get("id")?.trim() || null
  // query 形式优先(携带 org/name);否则用路径段。
  const rawId = queryId ?? (pathId ? solutionIdFromRoute(pathId) : null)

  const [target, setTarget] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!rawId) return
    let alive = true
    void (async () => {
      try {
        let solutionId: string
        let sessionId: string
        if (rawId.includes("/")) {
          // 保留 org/name 给会话创建，避免不同组织存在同名包时切到错误来源。
          const ensured = await ensureFromRegistry(rawId)
          solutionId = ensured.registryId
          sessionId = await createSessionFor(solutionId, ensured.registryId, ensured.roles)
        } else {
          // 纯 name 只允许 BA 内置方案；Hub 方案必须使用完整 org/name。
          sessionId = await createSessionFor(rawId)
          solutionId = rawId
        }
        if (alive) setTarget(`/sol/${solutionRouteSegment(solutionId)}/sess/${sessionId}`)
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "打开方案失败")
      }
    })()
    return () => {
      alive = false
    }
  }, [rawId])

  if (!rawId) return <Redirect to="/chat" />
  return (
    <>
      {/* 目标方案会话页是懒加载的：跳转期间把卡片留在原地，否则整屏空白。 */}
      {target ? <Redirect to={target} /> : null}
      <div className="flex min-h-screen items-center justify-center bg-[hsl(var(--background))] text-[hsl(var(--foreground))]">
        {error ? (
          <div className="max-w-md rounded-lg border border-[hsl(var(--border))] p-6 text-center">
            <div className="text-sm font-medium">无法打开方案</div>
            <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">{error}</div>
          </div>
        ) : (
          <div className="text-sm text-[hsl(var(--muted-foreground))]">正在打开方案…</div>
        )}
      </div>
    </>
  )
}
