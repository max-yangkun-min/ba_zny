import type { CardComponentProps } from "../../../lib/card-registry"
import { AlertCircle, CheckCircle, Clock, MapPin, Navigation, Users } from "lucide-react"
import { useState } from "react"

interface Modification {
  type: string
  original_time?: number
  new_time?: number
  original_altitude?: number
  new_altitude?: number
  original_platform?: string
  new_platform?: string
  added_waypoints?: number
  reason: string
}

interface ResolvedTask {
  id: string
  status: string
  lines?: Array<{
    name: string
    type: string
    width: number
    line: Array<{
      lat: number
      lon: number
      alt: number
      time: number
      description: string
    }>
  }>
  regions?: Array<unknown>
  info?: {
    target_name?: string
    target_type?: string
    strike_unit?: string
    strike_type?: string
  }
  modifications?: Modification[]
}

const getModificationIcon = (type: string) => {
  switch (type) {
    case "time_adjustment":
      return <Clock className="h-4 w-4" />
    case "altitude_adjustment":
      return <Navigation className="h-4 w-4" />
    case "platform_replacement":
      return <Users className="h-4 w-4" />
    case "route_adjustment":
      return <MapPin className="h-4 w-4" />
    default:
      return <AlertCircle className="h-4 w-4" />
  }
}

const getModificationColor = (type: string) => {
  switch (type) {
    case "time_adjustment":
      return "bg-blue-900 text-blue-200"
    case "altitude_adjustment":
      return "bg-green-900 text-green-200"
    case "platform_replacement":
      return "bg-purple-900 text-purple-200"
    case "route_adjustment":
      return "bg-orange-900 text-orange-200"
    default:
      return "bg-gray-900 text-gray-200"
  }
}

const getStatusBadge = (status: string) => {
  switch (status) {
    case "modified":
      return (
        <span className="rounded-full bg-orange-500 px-2 py-0.5 text-xs text-white">
          已修改
        </span>
      )
    case "unchanged":
      return (
        <span className="rounded-full bg-green-500 px-2 py-0.5 text-xs text-white">
          未变更
        </span>
      )
    case "removed":
      return (
        <span className="rounded-full bg-red-500 px-2 py-0.5 text-xs text-white">已移除</span>
      )
    default:
      return (
        <span className="rounded-full bg-gray-500 px-2 py-0.5 text-xs text-white">
          {status}
        </span>
      )
  }
}

const formatModificationDetail = (mod: Modification) => {
  const details = []

  if (
    mod.type === "time_adjustment" &&
    mod.original_time !== undefined &&
    mod.new_time !== undefined
  ) {
    const delay = mod.new_time - mod.original_time
    details.push(
      `时间调整: ${mod.original_time} → ${mod.new_time} (${delay > 0 ? "+" : ""}${delay}s)`,
    )
  }

  if (
    mod.type === "altitude_adjustment" &&
    mod.original_altitude !== undefined &&
    mod.new_altitude !== undefined
  ) {
    details.push(`高度调整: ${mod.original_altitude}m → ${mod.new_altitude}m`)
  }

  if (mod.type === "platform_replacement" && mod.original_platform && mod.new_platform) {
    details.push(`平台替换: ${mod.original_platform} → ${mod.new_platform}`)
  }

  if (mod.type === "route_adjustment" && mod.added_waypoints !== undefined) {
    details.push(`航路调整: +${mod.added_waypoints}`)
  }

  return details.join(", ") || mod.type
}

export function ResolutionModificationsCard({ card }: CardComponentProps) {
  const data = (card.payload || card.data) as ResolvedTask[] | undefined
  const [activeTab, setActiveTab] = useState<"modified" | "unchanged">("modified")

  if (!data || !Array.isArray(data)) {
    return (
      <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <p className="text-[hsl(var(--muted-foreground))]">数据格式无效</p>
      </div>
    )
  }

  const stats = {
    total: data.length,
    modified: data.filter((t) => t.status === "modified").length,
    unchanged: data.filter((t) => t.status === "unchanged").length,
    removed: data.filter((t) => t.status === "removed").length,
  }

  const modifiedTasks = data.filter(
    (task) => task.status === "modified" && task.modifications && task.modifications.length > 0,
  )
  const unchangedTasks = data.filter((task) => task.status === "unchanged")

  return (
    <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pt-6">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold">冲突消解详情</h3>
          <div className="flex gap-2">
            <span className="rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs">
              总计: {stats.total}
            </span>
            <span className="rounded-full bg-orange-500 px-2 py-0.5 text-xs text-white">
              已修改: {stats.modified}
            </span>
            <span className="rounded-full bg-green-500 px-2 py-0.5 text-xs text-white">
              未变更: {stats.unchanged}
            </span>
            {stats.removed > 0 && (
              <span className="rounded-full bg-red-500 px-2 py-0.5 text-xs text-white">
                已移除: {stats.removed}
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="px-6 pb-6 pt-4">
        {/* Tabs */}
        <div className="mb-4 grid w-full grid-cols-2 rounded-lg bg-[hsl(var(--muted))] p-1">
          <button
            type="button"
            onClick={() => setActiveTab("modified")}
            className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
              activeTab === "modified"
                ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))]"
            }`}
          >
            已修改任务 ({modifiedTasks.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("unchanged")}
            className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
              activeTab === "unchanged"
                ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
                : "text-[hsl(var(--muted-foreground))]"
            }`}
          >
            未变更 ({unchangedTasks.length})
          </button>
        </div>

        {activeTab === "modified" && (
          <div className="max-h-[500px] space-y-4 overflow-y-auto">
            {modifiedTasks.length === 0 ? (
              <div className="py-8 text-center text-[hsl(var(--muted-foreground))]">
                无修改任务
              </div>
            ) : (
              modifiedTasks.map((task) => (
                <div
                  key={task.id}
                  className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))]"
                >
                  <div className="px-4 pb-3 pt-4">
                    <div className="flex items-center justify-between">
                      <div className="space-y-1">
                        <h4 className="text-sm font-semibold">{task.id}</h4>
                        {task.info && (
                          <div className="flex items-center gap-2 text-xs text-[hsl(var(--muted-foreground))]">
                            <span>{task.info.target_name}</span>
                            <span>·</span>
                            <span>{task.info.strike_unit}</span>
                          </div>
                        )}
                      </div>
                      {getStatusBadge(task.status)}
                    </div>
                  </div>
                  <div className="px-4 pb-4">
                    <div className="space-y-2">
                      {task.modifications?.map((mod, idx) => (
                        <div
                          key={idx}
                          className={`flex items-start gap-2 rounded-lg p-2 ${getModificationColor(mod.type)}`}
                        >
                          <div className="mt-0.5">{getModificationIcon(mod.type)}</div>
                          <div className="flex-1 text-sm">
                            <div className="font-medium">
                              {formatModificationDetail(mod)}
                            </div>
                            <div className="mt-1 text-xs opacity-80">原因: {mod.reason}</div>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>
        )}

        {activeTab === "unchanged" && (
          <div className="max-h-[500px] overflow-y-auto">
            {unchangedTasks.length === 0 ? (
              <div className="py-8 text-center text-[hsl(var(--muted-foreground))]">
                无未变更任务
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {unchangedTasks.map((task) => (
                  <div
                    key={task.id}
                    className="rounded-lg border border-[hsl(var(--border))] p-3"
                  >
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-sm font-medium">{task.id}</div>
                        {task.info && (
                          <div className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
                            {task.info.target_name} · {task.info.strike_unit}
                          </div>
                        )}
                      </div>
                      <CheckCircle className="h-4 w-4 text-green-500" />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
