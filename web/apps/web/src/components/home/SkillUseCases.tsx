import { lazy, Suspense, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { useLocation } from "wouter"
import { readSkillCases, skillCasesKey, type HomeCase } from "@/agent/api/home-cases"
import { CaseCover } from "./CaseCover"

const HomeCaseDialog = lazy(() => import("./HomeCaseDialog"))

/** Read-only case cards for a skill detail surface. */
export function SkillUseCases({ skillId, onUseCase }: {
  skillId: string
  onUseCase?: (item: HomeCase) => void
}) {
  const [, navigate] = useLocation()
  const cases = useQuery({
    queryKey: [...skillCasesKey, skillId],
    queryFn: ({ signal }) => readSkillCases(skillId, signal),
    enabled: Boolean(skillId),
  })
  const [openId, setOpenId] = useState<string | null>(null)
  const openCase = cases.data?.find((item) => item.id === openId)
  if (!cases.data?.length) return null
  return <section aria-label="使用案例" className="space-y-2">
    <h3 className="text-sm font-medium">使用案例</h3>
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
      {cases.data.slice(0, 3).map((item) => (
        <button type="button" key={item.id} className="overflow-hidden rounded-lg border text-left hover:bg-accent"
          onClick={() => setOpenId(item.id)}>
          <CaseCover item={item} className="h-24" />
          <span className="block truncate px-2 py-1.5 text-sm" title={item.name}>{item.name}</span>
        </button>
      ))}
    </div>
    {openCase && <Suspense fallback={null}>
      <HomeCaseDialog item={openCase} onClose={() => setOpenId(null)}
        onUse={onUseCase ?? ((item) => navigate(`/chat?${new URLSearchParams({ use_case: item.id })}`))} />
    </Suspense>}
  </section>
}
