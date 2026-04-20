import { type GisGoal, type GisGoalStatus, useGisStore } from "@agent/core"
import { Flag, Sparkles } from "lucide-react"

const EMPTY_GOALS: GisGoal[] = []

const STATUS_LABELS: Record<GisGoalStatus, string> = {
  pending: "待开始",
  active: "进行中",
  done: "已完成",
  cancelled: "已取消",
}

const STATUS_CLASS_NAMES: Record<GisGoalStatus, string> = {
  pending: "bg-amber-500/12 text-amber-700",
  active: "bg-sky-500/12 text-sky-700",
  done: "bg-emerald-500/12 text-emerald-700",
  cancelled: "bg-slate-500/12 text-slate-700",
}

const PRIORITY_LABELS: Record<GisGoal["priority"], string> = {
  1: "高优先级",
  2: "中优先级",
  3: "低优先级",
}

export function GoalsPanel({
  sessionId,
  loading = false,
}: {
  sessionId: string
  loading?: boolean
}) {
  const goals = useGisStore((state) => state.goalsBySession[sessionId] ?? EMPTY_GOALS)

  if (loading && goals.length === 0) {
    return <EmptyState icon={Flag} title="目标加载中..." description="正在同步当前会话的目标清单。" />
  }

  if (goals.length === 0) {
    return (
      <EmptyState
        icon={Sparkles}
        title="还没有目标"
        description="让 AI 帮你添加第一个目标，例如“新增目标：占领东部港口”。"
      />
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-3">
        <div>
          <div className="text-sm font-semibold text-[hsl(var(--foreground))]">目标清单</div>
          <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
            共 {goals.length} 项当前目标
          </div>
        </div>
        <div className="rounded-full bg-[hsl(var(--accent))] px-2.5 py-1 text-[11px] text-[hsl(var(--muted-foreground))]">
          AI 驱动
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        <div className="flex flex-col gap-2">
          {goals.map((goal) => (
            <article
              key={goal.id}
              className="rounded-xl border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-3"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-medium text-[hsl(var(--foreground))]">
                    {goal.title}
                  </h3>
                  {goal.description ? (
                    <p className="mt-1 line-clamp-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">
                      {goal.description}
                    </p>
                  ) : null}
                </div>
                <span
                  className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-medium ${STATUS_CLASS_NAMES[goal.status]}`}
                >
                  {STATUS_LABELS[goal.status]}
                </span>
              </div>
              <div className="mt-3 flex items-center justify-between gap-2 text-[11px] text-[hsl(var(--muted-foreground))]">
                <span>{PRIORITY_LABELS[goal.priority]}</span>
                <span>更新于 {formatTime(goal.updated_at)}</span>
              </div>
            </article>
          ))}
        </div>
      </div>
    </div>
  )
}

function EmptyState({
  icon: Icon,
  title,
  description,
}: {
  icon: typeof Flag
  title: string
  description: string
}) {
  return (
    <div className="flex h-full items-center justify-center px-6">
      <div className="max-w-xs rounded-2xl border border-dashed border-[hsl(var(--border))] bg-[hsl(var(--card))] px-6 py-8 text-center">
        <div className="mx-auto mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[hsl(var(--accent))] text-[hsl(var(--muted-foreground))]">
          <Icon size={20} />
        </div>
        <p className="text-sm font-medium text-[hsl(var(--foreground))]">{title}</p>
        <p className="mt-2 text-xs leading-5 text-[hsl(var(--muted-foreground))]">{description}</p>
      </div>
    </div>
  )
}

function formatTime(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) {
    return value
  }
  return date.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
}
