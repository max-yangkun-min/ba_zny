import { apiFetch, sessionsApi, solutionsApi } from "@blade-hq/agent-kit/react"
import { useEffect, useState } from "react"
import { Redirect, useParams, useSearch } from "wouter"

/**
 * 深链:`/open-solution/:solutionId` 或 `/open-solution?id=<org>/<name>`
 *  —— 给一个 solution 标识就「(必要时先下载注册) + 建会话 + 进对话页」。
 *
 * 用于外部入口(如 blade-os 桌面上「界面+skill」方案的图标)直接打开某 solution 的
 * 对话页:
 *  - 本地标识 `:solutionId`(builtin / 已注册):直接建会话;
 *  - 远端标识 `?id=<org>/<name>`(skill_registry 托管、本地还没有):先调
 *    /api/solutions/ensure-from-registry 让 blade-agent 下载并热加载注册,拿到本地
 *    solution_id 后再建会话。
 * 成功后重定向 /sol/:id/sess/:sessionId(SolutionShell 按 layout_type 渲染)。
 */
async function ensureFromRegistry(registryId: string): Promise<string> {
  const { solution_id } = await apiFetch<{ solution_id: string }>(
    "/api/solutions/ensure-from-registry",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ registry_id: registryId }),
    },
  )
  return solution_id
}

async function createSessionFor(solutionId: string): Promise<string> {
  // 选默认角色:多角色取第一个非 default,否则 default / 首个 / null(服务端默认)。
  let bizRoleId: string | null = null
  try {
    const roles = await solutionsApi.fetchSolutionBizRoles(solutionId)
    const selectable = roles.filter((r) => r.id !== "default")
    bizRoleId = selectable[0]?.id ?? roles[0]?.id ?? null
  } catch {
    /* 取不到角色就用 null,服务端按默认角色建会话 */
  }
  const { session_id } = await sessionsApi.createSessionWithRequest({
    solution_id: solutionId,
    biz_role_id: bizRoleId,
  })
  return session_id
}

export function OpenSolutionRoute() {
  const { solutionId: pathId } = useParams<{ solutionId?: string }>()
  const search = useSearch()
  const queryId = new URLSearchParams(search).get("id")?.trim() || null
  // query 形式优先(携带 org/name);否则用路径段。
  const rawId = queryId ?? pathId ?? null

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
          // org/name(?id= 或带 org 的标识)→ 明确从 registry 下载注册,换本地 id。
          solutionId = await ensureFromRegistry(rawId)
          sessionId = await createSessionFor(solutionId)
        } else {
          // 纯 name(旧式路径链接)→ 先试本地(builtin/已注册);本地没有再按名下载。
          try {
            sessionId = await createSessionFor(rawId)
            solutionId = rawId
          } catch (localErr) {
            solutionId = await ensureFromRegistry(rawId).catch(() => {
              throw localErr
            })
            sessionId = await createSessionFor(solutionId)
          }
        }
        if (alive) setTarget(`/sol/${solutionId}/sess/${sessionId}`)
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "打开方案失败")
      }
    })()
    return () => {
      alive = false
    }
  }, [rawId])

  if (!rawId) return <Redirect to="/chat" />
  if (target) return <Redirect to={target} />
  return (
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
  )
}
