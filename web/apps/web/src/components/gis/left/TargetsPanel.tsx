import { type GisTarget, useGisStore } from "@agent/core"
import { Sparkles } from "lucide-react"

const EMPTY_TARGETS: GisTarget[] = []

const STATUS_LABELS = {
  pending: "待开始",
  active: "进行中",
  done: "已完成",
  cancelled: "已取消",
} as const

const STATUS_CLASS_NAMES = {
  pending: "bg-amber-500/12 text-amber-700",
  active: "bg-rose-500/12 text-rose-700",
  done: "bg-emerald-500/12 text-emerald-700",
  cancelled: "bg-slate-500/12 text-slate-700",
} as const

export function TargetsPanel({
  sessionId,
  loading = false,
}: {
  sessionId: string
  loading?: boolean
}) {
  const targets = useGisStore((state) => state.targetsBySession[sessionId] ?? EMPTY_TARGETS)

  if (loading && targets.length === 0) {
    return <EmptyState title="打击清单加载中..." description="正在同步当前会话的打击清单。" />
  }

  if (targets.length === 0) {
    return (
      <EmptyState
        title="还没有打击清单"
        description="让 AI 帮你添加第一个打击目标，例如“新增打击清单：某指挥部”。"
      />
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
        <div>
          <div className="text-sm font-semibold text-[hsl(var(--foreground))]">打击清单</div>
          <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            共 {targets.length} 项打击对象
          </div>
        </div>
        <div className="rounded-full bg-[hsl(var(--accent))] px-2.5 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
          AI 驱动
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-2">
          {targets.map((target) => (
            <article
              key={target.id}
              className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                    {target.name}
                  </h3>
                  {target.location ? (
                    <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                      位置：{target.location}
                    </p>
                  ) : null}
                  {target.lat != null && target.lng != null ? (
                    <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                      ({target.lat}, {target.lng})
                    </p>
                  ) : null}
                  {target.description ? (
                    <p className="mt-2 line-clamp-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                      {target.description}
                    </p>
                  ) : null}
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-medium ${STATUS_CLASS_NAMES[target.status]}`}
                >
                  {STATUS_LABELS[target.status]}
                </span>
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
