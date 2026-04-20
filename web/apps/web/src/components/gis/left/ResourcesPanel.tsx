import { type GisResource, useGisStore } from "@agent/core"
import { Sparkles } from "lucide-react"

const EMPTY_RESOURCES: GisResource[] = []

export function ResourcesPanel({
  sessionId,
  loading = false,
}: {
  sessionId: string
  loading?: boolean
}) {
  const resources = useGisStore((state) =>
    state.resourcesBySession[sessionId] ?? EMPTY_RESOURCES,
  )

  if (loading && resources.length === 0) {
    return <EmptyState title="资源加载中..." description="正在同步当前会话的资源清单。" />
  }

  if (resources.length === 0) {
    return (
      <EmptyState
        title="还没有资源"
        description="让 AI 帮你添加第一个资源，例如“新增资源：步兵一营 300 人”。"
      />
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
        <div>
          <div className="text-sm font-semibold text-[hsl(var(--foreground))]">资源清单</div>
          <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            共 {resources.length} 项可调配资源
          </div>
        </div>
        <div className="rounded-full bg-[hsl(var(--accent))] px-2.5 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
          AI 驱动
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-2">
          {resources.map((resource) => (
            <article
              key={resource.id}
              className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                    {resource.name}
                  </h3>
                  <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                    {resource.type}
                    {resource.location ? ` · ${resource.location}` : ""}
                  </p>
                  {resource.note ? (
                    <p className="mt-2 line-clamp-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                      {resource.note}
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0 text-right">
                  <div className="text-sm font-semibold text-[hsl(var(--foreground))]">
                    {formatQuantity(resource.quantity)}
                  </div>
                  {resource.unit ? (
                    <div className="mt-1 text-[11px] text-[hsl(var(--muted-foreground))]">
                      {resource.unit}
                    </div>
                  ) : null}
                </div>
              </div>
            </article>
          ))}
        </div>
      </div>
    </div>
  )
}

function EmptyState({
  title,
  description,
}: {
  title: string
  description: string
}) {
  return (
    <div className="flex h-full items-center justify-center px-6">
      <div className="max-w-xs rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center">
        <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
          <Sparkles size={20} />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}

function formatQuantity(quantity: number) {
  return Number.isInteger(quantity) ? quantity.toString() : quantity.toFixed(2)
}
