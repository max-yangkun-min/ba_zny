import { lazy, Suspense, useEffect, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Info } from "lucide-react"
import { homeCasesKey, readHomeCases, type HomeCase } from "@/agent/api/home-cases"
import { CaseCover } from "./CaseCover"

const HomeCaseDialog = lazy(() => import("./HomeCaseDialog"))

export default function HomeCaseCards({ ids, onUse, onPreview }: {
  ids: string[]
  onUse: (item: HomeCase) => void
  onPreview: (prompt: string | null) => void
}) {
  const cases = useQuery({
    queryKey: [...homeCasesKey, ...ids],
    queryFn: ({ signal }) => readHomeCases(ids, signal),
    enabled: ids.length > 0,
  })
  const [openId, setOpenId] = useState<string | null>(null)
  useEffect(() => () => onPreview(null), [onPreview])
  const openCase = cases.data?.find((item) => item.id === openId)
  if (!ids.length) return null
  if (cases.isError) return <button type="button" className="self-center text-sm text-muted-foreground underline" onClick={() => void cases.refetch()}>案例暂不可用，点击重试</button>

  return (
    <section aria-label="首页案例">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {cases.data?.map((item) => (
          <div key={item.id} className="relative min-w-0 rounded-lg border bg-card"
            onPointerEnter={(event) => { if (event.pointerType !== "touch") onPreview(item.prompt) }}
            onPointerLeave={() => onPreview(null)}>
            <button type="button" className="block w-full overflow-hidden rounded-lg text-left hover:bg-accent"
              onFocus={() => onPreview(item.prompt)} onBlur={() => onPreview(null)}
              onClick={() => { onPreview(null); onUse(item) }}>
              <CaseCover item={item} className="h-24" />
              <span className="block truncate px-2 py-1.5 pr-8 text-sm font-medium" title={item.name}>{item.name}</span>
            </button>
            <button type="button" className="absolute bottom-0.5 right-0.5 rounded p-1.5 hover:bg-muted"
              aria-label={`查看案例：${item.name}`} onClick={() => { onPreview(null); setOpenId(item.id) }}>
              <Info size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>
      {openCase && <Suspense fallback={null}><HomeCaseDialog item={openCase} onClose={() => setOpenId(null)} onUse={onUse} /></Suspense>}
    </section>
  )
}
