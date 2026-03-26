import type { CardComponentProps } from "../../../lib/card-registry"
import {
  Activity,
  AlertTriangle,
  BarChart3,
  CheckCircle,
  Target,
  Users,
  XCircle,
} from "lucide-react"

interface ResolutionAction {
  conflict_id: string
  resolution_type: string
  affected_tasks: string[]
  success: boolean
}

interface ResourceUtilization {
  utilization_rate: number
  tasks: string[]
}

interface ResolutionSummary {
  total_plans: number
  unchanged_plans: number
  modified_plans: number
  removed_plans: number
  conflicts_resolved: number
  resolution_actions?: ResolutionAction[]
  validation?: {
    all_conflicts_resolved: boolean
    new_conflicts_detected: boolean
    resource_utilization?: Record<string, ResourceUtilization>
  }
}

const getResolutionTypeLabel = (type: string) => {
  const labels: Record<string, string> = {
    time_adjustment: "时间调整",
    altitude_adjustment: "高度调整",
    platform_replacement: "平台替换",
    route_adjustment: "航路调整",
    reschedule: "重新排程",
  }
  return labels[type] || type
}

export function ResolutionSummaryCard({ card }: CardComponentProps) {
  const data = (card.payload || card.data) as ResolutionSummary | undefined

  if (!data) {
    return (
      <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <p className="text-[hsl(var(--muted-foreground))]">摘要数据格式无效</p>
      </div>
    )
  }

  const modificationRate =
    data.total_plans > 0
      ? ((data.modified_plans / data.total_plans) * 100).toFixed(1)
      : "0"
  const unchangedRate =
    data.total_plans > 0
      ? ((data.unchanged_plans / data.total_plans) * 100).toFixed(1)
      : "0"

  const actionTypes = data.resolution_actions?.reduce(
    (acc, action) => {
      const type = action.resolution_type
      if (!acc[type]) {
        acc[type] = { count: 0, tasks: new Set<string>() }
      }
      acc[type].count++
      for (const task of action.affected_tasks) {
        acc[type].tasks.add(task)
      }
      return acc
    },
    {} as Record<string, { count: number; tasks: Set<string> }>,
  )

  const resourceStats = Object.entries(data.validation?.resource_utilization || {})
    .map(([resource, info]) => ({
      resource,
      utilization_rate: (info.utilization_rate * 100).toFixed(1),
      task_count: info.tasks.length,
      tasks: info.tasks,
      status:
        info.utilization_rate > 0.8
          ? "高负载"
          : info.utilization_rate > 0.3
            ? "正常"
            : "低负载",
      color:
        info.utilization_rate > 0.8
          ? "text-red-500"
          : info.utilization_rate > 0.3
            ? "text-green-500"
            : "text-blue-500",
    }))
    .sort((a, b) => Number.parseFloat(b.utilization_rate) - Number.parseFloat(a.utilization_rate))

  return (
    <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pt-6">
        <h3 className="flex items-center gap-2 text-lg font-semibold">
          <BarChart3 className="h-5 w-5" />
          冲突消解总结
        </h3>
      </div>
      <div className="space-y-6 px-6 pb-6 pt-4">
        {/* Basic Stats */}
        <div>
          <h4 className="mb-3 flex items-center gap-2 text-sm font-medium">
            <Activity className="h-4 w-4" />
            基础统计
          </h4>
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <div className="rounded-lg border border-[hsl(var(--border))] p-3">
              <div className="text-2xl font-bold">{data.total_plans}</div>
              <div className="text-xs text-[hsl(var(--muted-foreground))]">总计方案</div>
            </div>
            <div className="rounded-lg border border-[hsl(var(--border))] p-3">
              <div className="text-2xl font-bold text-green-500">{data.unchanged_plans}</div>
              <div className="text-xs text-[hsl(var(--muted-foreground))]">
                未变更 ({unchangedRate}%)
              </div>
            </div>
            <div className="rounded-lg border border-[hsl(var(--border))] p-3">
              <div className="text-2xl font-bold text-orange-500">{data.modified_plans}</div>
              <div className="text-xs text-[hsl(var(--muted-foreground))]">
                已修改 ({modificationRate}%)
              </div>
            </div>
            <div className="rounded-lg border border-[hsl(var(--border))] p-3">
              <div className="text-2xl font-bold text-blue-500">{data.conflicts_resolved}</div>
              <div className="text-xs text-[hsl(var(--muted-foreground))]">冲突已消解</div>
            </div>
          </div>
        </div>

        {/* Validation Results */}
        <div>
          <h4 className="mb-3 flex items-center gap-2 text-sm font-medium">
            <Target className="h-4 w-4" />
            验证结果
          </h4>
          <div className="space-y-2">
            <div className="flex items-center justify-between rounded-lg bg-[hsl(var(--secondary))] p-3">
              <span className="text-sm">所有冲突已消解</span>
              {data.validation?.all_conflicts_resolved ? (
                <div className="flex items-center gap-1 text-green-500">
                  <CheckCircle className="h-4 w-4" />
                  <span className="text-sm">是</span>
                </div>
              ) : (
                <div className="flex items-center gap-1 text-red-500">
                  <XCircle className="h-4 w-4" />
                  <span className="text-sm">否</span>
                </div>
              )}
            </div>
            <div className="flex items-center justify-between rounded-lg bg-[hsl(var(--secondary))] p-3">
              <span className="text-sm">检测到新冲突</span>
              {data.validation?.new_conflicts_detected ? (
                <div className="flex items-center gap-1 text-orange-500">
                  <AlertTriangle className="h-4 w-4" />
                  <span className="text-sm">是</span>
                </div>
              ) : (
                <div className="flex items-center gap-1 text-green-500">
                  <CheckCircle className="h-4 w-4" />
                  <span className="text-sm">否</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Action Distribution */}
        {actionTypes && Object.keys(actionTypes).length > 0 && (
          <div>
            <h4 className="mb-3 text-sm font-medium">消解动作分布</h4>
            <div className="space-y-2">
              {Object.entries(actionTypes).map(([type, info]) => (
                <div
                  key={type}
                  className="flex items-center justify-between rounded bg-[hsl(var(--secondary))] p-2"
                >
                  <span className="text-sm">{getResolutionTypeLabel(type)}</span>
                  <div className="flex items-center gap-2">
                    <span className="rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs">
                      {info.count} 次
                    </span>
                    <span className="rounded-full bg-[hsl(var(--secondary))] px-2 py-0.5 text-xs">
                      {info.tasks.size} 个任务
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Resource Utilization */}
        {resourceStats.length > 0 && (
          <div>
            <h4 className="mb-3 flex items-center gap-2 text-sm font-medium">
              <Users className="h-4 w-4" />
              资源利用率
            </h4>
            <div className="max-h-[200px] space-y-2 overflow-y-auto">
              {resourceStats.slice(0, 10).map((resource) => (
                <div key={resource.resource} className="space-y-1">
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-medium">{resource.resource}</span>
                    <div className="flex items-center gap-2">
                      <span className={resource.color}>{resource.utilization_rate}%</span>
                      <span className="rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs">
                        {resource.task_count} 个任务
                      </span>
                    </div>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-[hsl(var(--muted))]">
                    <div
                      className="h-full rounded-full bg-sky-500 transition-all"
                      style={{ width: `${resource.utilization_rate}%` }}
                    />
                  </div>
                </div>
              ))}
              {resourceStats.length > 10 && (
                <div className="pt-2 text-center text-xs text-[hsl(var(--muted-foreground))]">
                  还有 {resourceStats.length - 10} 个资源...
                </div>
              )}
            </div>
          </div>
        )}

        {/* Summary Status */}
        <div className="rounded-lg bg-[hsl(var(--secondary))] p-4">
          <h4 className="mb-2 text-sm font-medium">消解总结</h4>
          <div className="space-y-1">
            {data.validation?.all_conflicts_resolved ? (
              <div className="flex items-start gap-2 text-sm text-green-400">
                <CheckCircle className="mt-0.5 h-4 w-4" />
                <span>所有冲突已成功消解，方案可执行</span>
              </div>
            ) : (
              <div className="flex items-start gap-2 text-sm text-orange-400">
                <AlertTriangle className="mt-0.5 h-4 w-4" />
                <span>部分冲突尚未完全消解，建议进一步调整</span>
              </div>
            )}

            {data.validation?.new_conflicts_detected && (
              <div className="flex items-start gap-2 text-sm text-orange-400">
                <AlertTriangle className="mt-0.5 h-4 w-4" />
                <span>消解过程中产生了新的冲突，需要注意</span>
              </div>
            )}

            {data.removed_plans > 0 && (
              <div className="flex items-start gap-2 text-sm text-red-400">
                <AlertTriangle className="mt-0.5 h-4 w-4" />
                <span>有 {data.removed_plans} 个方案被移除</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
