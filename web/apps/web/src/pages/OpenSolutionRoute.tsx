import { apiFetch, sessionsApi, solutionsApi } from "@/agent"
import { useEffect, useState } from "react"
import { Redirect, useParams, useSearch } from "wouter"
import { solutionIdFromRoute, solutionRouteSegment } from "@/lib/solution-route"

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
  let bizRoleId: string | null = null
  try {
    const roles = prefetchedRoles ?? (await solutionsApi.fetchSolutionBizRoles(solutionId))
    const selectable = roles.filter((r) => r.id !== "default")
    bizRoleId = selectable[0]?.id ?? roles[0]?.id ?? null
  } catch {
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
          const ensured = await ensureFromRegistry(rawId)
          solutionId = ensured.registryId
          sessionId = await createSessionFor(solutionId, ensured.registryId, ensured.roles)
        } else {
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
      {target ? <Redirect to={target} /> : null}
      <div className="flex min-h-screen items-center justify-center bg-background text-foreground">
        {error ? (
          <div className="max-w-md rounded-lg border border-border p-6 text-center">
            <div className="text-sm font-medium">无法打开方案</div>
            <div className="mt-1 text-xs text-muted-foreground">{error}</div>
          </div>
        ) : (
          <div className="text-sm text-muted-foreground">正在打开方案…</div>
        )}
      </div>
    </>
  )
}
