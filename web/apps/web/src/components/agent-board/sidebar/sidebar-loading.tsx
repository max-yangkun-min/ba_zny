import { useAgentAppearance } from "@/agent/api/public-config"
export function FactorySidebarProjectsLoading({ count = 5 }: { count?: number }) {
  return (
    <div
      aria-label="正在加载项目"
      aria-busy="true"
      className="space-y-1 animate-pulse"
    >
      {Array.from({ length: count }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-9 items-center gap-2 px-2">
          <div className="h-3 w-3 shrink-0 rounded bg-sidebar-item-active" />
          <div className="h-5 w-5 shrink-0 rounded bg-sidebar-item-active" />
          <div
            className={`h-3 rounded bg-sidebar-item-active ${
              index % 3 === 0 ? "w-28" : index % 3 === 1 ? "w-36" : "w-24"
            }`}
          />
        </div>
      ))}
    </div>
  )
}

export function FactorySidebarSessionsLoading() {
  return (
    <div aria-label="正在加载项目对话" aria-busy="true" className="space-y-1 py-1 animate-pulse">
      {Array.from({ length: 2 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-7 items-center gap-2 px-2">
          <div className="h-3 w-3 shrink-0 rounded bg-sidebar-item-active" />
          <div className={`h-2.5 rounded bg-sidebar-item-active ${index === 0 ? "w-28" : "w-20"}`} />
        </div>
      ))}
    </div>
  )
}

export function FactorySearchResultsLoading() {
  const { softwareFactoryTitle } = useAgentAppearance()
  return (
    <div aria-label={`正在搜索${softwareFactoryTitle}内容`} aria-busy="true" className="space-y-2 px-3 py-3 animate-pulse">
      {Array.from({ length: 4 }).map((_, index) => (
        <div key={index} aria-hidden="true" className="flex h-10 items-center gap-3">
          <div className="h-7 w-7 shrink-0 rounded-[8px] bg-accent" />
          <div className={`h-3 rounded bg-accent ${index % 2 === 0 ? "w-40" : "w-28"}`} />
        </div>
      ))}
    </div>
  )
}

