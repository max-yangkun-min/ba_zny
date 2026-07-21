import type { CardComponentProps } from "../../../lib/card-registry"
import { Activity, Calendar, Clock, Users } from "lucide-react"
import { useMemo, useState } from "react"

interface ExecutionTask {
  sequence: number
  task_id: string
  start_time: number
  end_time: number
  platform: string
}

const getPlatformColor = (index: number) => {
  const colors = [
    "bg-blue-500",
    "bg-green-500",
    "bg-purple-500",
    "bg-orange-500",
    "bg-pink-500",
    "bg-indigo-500",
    "bg-yellow-500",
    "bg-red-500",
  ]
  return colors[index % colors.length]
}

export function ExecutionOrderCard({ card }: CardComponentProps) {
  const data = (card.payload || card.data) as ExecutionTask[] | undefined
  const [activeTab, setActiveTab] = useState<"gantt" | "timeline" | "platforms">("gantt")

  if (!data || !Array.isArray(data)) {
    return (
      <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4">
        <p className="text-[hsl(var(--muted-foreground))]">执行数据格式无效</p>
      </div>
    )
  }

  const stats = useMemo(() => {
    const platforms = new Map<string, { count: number; totalTime: number; tasks: string[] }>()
    let earliestStart = Number.POSITIVE_INFINITY
    let latestEnd = Number.NEGATIVE_INFINITY

    for (const task of data) {
      earliestStart = Math.min(earliestStart, task.start_time)
      latestEnd = Math.max(latestEnd, task.end_time)

      if (!platforms.has(task.platform)) {
        platforms.set(task.platform, { count: 0, totalTime: 0, tasks: [] })
      }
      const platformData = platforms.get(task.platform)!
      platformData.count++
      platformData.totalTime += task.end_time - task.start_time
      platformData.tasks.push(task.task_id)
    }

    const parallelGroups: string[][] = []
    for (let i = 0; i < data.length; i++) {
      const task1 = data[i]
      const group = [task1.task_id]
      for (let j = 0; j < data.length; j++) {
        if (i !== j) {
          const task2 = data[j]
          if (task1.start_time < task2.end_time && task2.start_time < task1.end_time) {
            group.push(task2.task_id)
          }
        }
      }
      if (group.length > 1) {
        const sortedGroup = [...new Set(group)].sort()
        const exists = parallelGroups.some(
          (g) =>
            g.length === sortedGroup.length && g.every((v, idx) => v === sortedGroup[idx]),
        )
        if (!exists) {
          parallelGroups.push(sortedGroup)
        }
      }
    }

    return {
      total: data.length,
      platforms: Array.from(platforms.entries()).map(([name, info]) => ({ name, ...info })),
      timeRange: {
        start: earliestStart,
        end: latestEnd,
        duration: latestEnd - earliestStart,
      },
      parallelGroups,
    }
  }, [data])

  const ganttData = useMemo(() => {
    const minTime = stats.timeRange.start
    const totalDuration = stats.timeRange.duration

    return data.map((task) => ({
      ...task,
      duration: task.end_time - task.start_time,
      startPercent: ((task.start_time - minTime) / totalDuration) * 100,
      widthPercent: ((task.end_time - task.start_time) / totalDuration) * 100,
    }))
  }, [data, stats])

  const tasksByPlatform = useMemo(() => {
    const grouped = new Map<string, typeof ganttData>()
    for (const task of ganttData) {
      if (!grouped.has(task.platform)) {
        grouped.set(task.platform, [])
      }
      grouped.get(task.platform)!.push(task)
    }
    return Array.from(grouped.entries())
  }, [ganttData])

  return (
    <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pt-6">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-2 text-lg font-semibold">
            <Activity className="h-5 w-5" />
            任务执行顺序
          </span>
          <div className="flex gap-2">
            <span className="flex items-center gap-1 rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs">
              <Clock className="h-3 w-3" />
              总任务: {stats.total}
            </span>
            <span className="flex items-center gap-1 rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs">
              <Calendar className="h-3 w-3" />
              时间跨度: {stats.timeRange.duration}
            </span>
          </div>
        </div>
      </div>
      <div className="px-6 pb-6 pt-4">
        {/* Tabs */}
        <div className="mb-4 grid w-full grid-cols-3 rounded-lg bg-[hsl(var(--muted))] p-1">
          {(["gantt", "timeline", "platforms"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setActiveTab(tab)}
              className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                activeTab === tab
                  ? "bg-[hsl(var(--background))] text-[hsl(var(--foreground))] shadow-sm"
                  : "text-[hsl(var(--muted-foreground))]"
              }`}
            >
              {tab === "gantt" ? "甘特图" : tab === "timeline" ? "时间线" : "平台分配"}
            </button>
          ))}
        </div>

        {activeTab === "gantt" && (
          <div className="space-y-4">
            <div className="mb-2 text-sm text-[hsl(var(--muted-foreground))]">
              时间范围: {stats.timeRange.start} - {stats.timeRange.end}
            </div>

            <div className="max-h-[400px] space-y-2 overflow-y-auto">
              {tasksByPlatform.map(([platform, tasks], platformIndex) => (
                <div key={platform} className="space-y-1">
                  <div className="text-sm font-medium text-[hsl(var(--muted-foreground))]">
                    {platform}
                  </div>
                  <div className="relative h-8 rounded bg-[hsl(var(--secondary))]">
                    {tasks.map((task) => (
                      <div
                        key={task.task_id}
                        className={`absolute top-1 flex h-6 items-center justify-center overflow-hidden rounded text-xs text-white ${getPlatformColor(platformIndex)}`}
                        style={{
                          left: `${task.startPercent}%`,
                          width: `${task.widthPercent}%`,
                          minWidth: "40px",
                        }}
                        title={`${task.task_id}: ${task.start_time}-${task.end_time}`}
                      >
                        <span className="truncate px-1">{task.task_id}</span>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {stats.parallelGroups.length > 0 && (
              <div className="mt-4 rounded bg-[hsl(var(--secondary))] p-3">
                <h4 className="mb-2 text-sm font-medium">并行执行组</h4>
                <div className="space-y-1">
                  {stats.parallelGroups.slice(0, 5).map((group, idx) => (
                    <div key={idx} className="text-xs text-[hsl(var(--muted-foreground))]">
                      {idx + 1}. {group.join(", ")}
                    </div>
                  ))}
                  {stats.parallelGroups.length > 5 && (
                    <div className="text-xs text-[hsl(var(--muted-foreground))]">
                      还有 {stats.parallelGroups.length - 5} 个并行组...
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === "timeline" && (
          <div className="max-h-[450px] space-y-2 overflow-y-auto">
            {data.map((task) => (
              <div
                key={task.task_id}
                className="flex items-center justify-between rounded-lg border border-[hsl(var(--border))] p-3"
              >
                <div className="flex items-center gap-3">
                  <span className="flex min-w-[40px] items-center justify-center rounded-full border border-[hsl(var(--border))] px-2 py-0.5 text-xs">
                    #{task.sequence}
                  </span>
                  <div>
                    <div className="text-sm font-medium">{task.task_id}</div>
                    <div className="text-xs text-[hsl(var(--muted-foreground))]">
                      平台: {task.platform}
                    </div>
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-sm">
                    {task.start_time} - {task.end_time}
                  </div>
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">
                    时长: {task.end_time - task.start_time}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {activeTab === "platforms" && (
          <div className="max-h-[450px] space-y-3 overflow-y-auto">
            {stats.platforms.map((platform, index) => (
              <div
                key={platform.name}
                className="rounded-lg border border-[hsl(var(--border))] p-4"
              >
                <div className="mb-2 flex items-start justify-between">
                  <div className="flex items-center gap-2">
                    <Users className="h-4 w-4" />
                    <span className="font-medium">{platform.name}</span>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs text-white ${getPlatformColor(index)}`}
                  >
                    {platform.count} 个任务
                  </span>
                </div>
                <div className="space-y-1 text-sm">
                  <div className="text-[hsl(var(--muted-foreground))]">
                    总执行时间: {platform.totalTime}
                  </div>
                  <div className="text-[hsl(var(--muted-foreground))]">
                    分配任务: {platform.tasks.slice(0, 3).join(", ")}
                    {platform.tasks.length > 3 && ` ... +${platform.tasks.length - 3}`}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
