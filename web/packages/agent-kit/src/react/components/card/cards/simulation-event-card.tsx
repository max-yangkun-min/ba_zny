import type { CardComponentProps } from "../../../lib/card-registry"
import {
  Bomb,
  Download,
  Flag,
  Info,
  MapPin,
  Pause,
  Play,
  Rocket,
  Shield,
  Target,
  Zap,
} from "lucide-react"
import { memo, useCallback, useEffect, useMemo, useState } from "react"

interface SimulationEvent {
  time: number
  type: "start" | "deploy" | "strike" | "hit" | "damage" | "defense" | "end" | "info"
  title: string
  description: string
  severity?: "critical" | "high" | "medium" | "low" | "info"
}

interface SimulationEventCardPayload {
  planName: string
  simulationId: string
  simulationTime: string
  duration: number
  events: SimulationEvent[]
}

const eventStyles = {
  start: { Icon: Rocket, color: "#0284c7", bg: "bg-sky-950" },
  deploy: { Icon: MapPin, color: "#0369a1", bg: "bg-sky-950" },
  strike: { Icon: Zap, color: "#075985", bg: "bg-sky-900" },
  hit: { Icon: Target, color: "#0ea5e9", bg: "bg-sky-950" },
  damage: { Icon: Bomb, color: "#0c4a6e", bg: "bg-sky-900" },
  defense: { Icon: Shield, color: "#0284c7", bg: "bg-sky-950" },
  end: { Icon: Flag, color: "#475569", bg: "bg-slate-950" },
  info: { Icon: Info, color: "#64748b", bg: "bg-slate-950" },
}

const severityStyles = {
  critical: { badge: "bg-sky-900 text-white", label: "严重" },
  high: { badge: "bg-sky-700 text-white", label: "重要" },
  medium: { badge: "bg-sky-600 text-white", label: "中等" },
  low: { badge: "bg-sky-500 text-white", label: "一般" },
  info: { badge: "bg-slate-500 text-white", label: "信息" },
}

const formatTime = (seconds: number): string => {
  const mins = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`
}

const showLogState = new Map<string, boolean>()

const SimulationEventControlPanel = memo(function SimulationEventControlPanel({
  cardId,
  card,
}: {
  cardId: string
  card: CardComponentProps["card"]
}) {
  const [showLog, setShowLogInternal] = useState(() => showLogState.get(cardId) || false)

  const setShowLog = useCallback(
    (value: boolean) => {
      showLogState.set(cardId, value)
      setShowLogInternal(value)
    },
    [cardId],
  )

  const toggleShowLog = useCallback(() => {
    setShowLog(!showLog)
  }, [showLog, setShowLog])

  const handleDownload = useCallback(() => {
    try {
      const jsonContent = JSON.stringify(card, null, 2)
      const blob = new Blob([jsonContent], { type: "application/json" })
      const url = URL.createObjectURL(blob)
      const link = document.createElement("a")
      link.href = url
      link.download = `${card.title || "simulation-events"}.json`
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
    } catch (err) {
      console.error("下载失败:", err)
    }
  }, [card])

  return (
    <div className="border-t border-[hsl(var(--border))] p-4">
      <div className="flex gap-2">
        <button
          type="button"
          onClick={toggleShowLog}
          className={`rounded-md px-3 py-1.5 text-sm ${
            showLog
              ? "bg-[hsl(var(--accent))] text-[hsl(var(--accent-foreground))]"
              : "border border-[hsl(var(--border))] text-[hsl(var(--foreground))]"
          }`}
        >
          查看日志
        </button>
        <button
          type="button"
          onClick={handleDownload}
          title="下载事件数据"
          className="flex items-center gap-1 rounded-md border border-[hsl(var(--border))] px-3 py-1.5 text-sm text-[hsl(var(--foreground))]"
        >
          <Download className="h-4 w-4" />
          下载数据
        </button>
      </div>
      {showLog && (
        <div className="mt-4 rounded-lg bg-[hsl(var(--muted))] p-4">
          <h4 className="mb-2 text-sm font-semibold">LLM生成的源码：</h4>
          <div className="max-h-96 overflow-y-auto">
            <pre className="whitespace-pre-wrap text-xs">
              <code>{JSON.stringify(card, null, 2)}</code>
            </pre>
          </div>
        </div>
      )}
    </div>
  )
})

function SimulationEventCardComponent({ card }: CardComponentProps) {
  const payload = card.payload as SimulationEventCardPayload | undefined
  const title = card.title || "仿真事件时间线"

  const [currentTime, setCurrentTime] = useState(0)
  const [isPlaying, setIsPlaying] = useState(false)

  const cardId = useMemo(() => {
    return `simulation-event-card-${card.id || payload?.simulationId || "default"}`
  }, [card.id, payload?.simulationId])

  const planName = payload?.planName || "未知方案"
  const simulationId = payload?.simulationId || "未知ID"
  const simulationTime = payload?.simulationTime || "未知时间"
  const duration = payload?.duration || 0
  const events = useMemo(() => payload?.events || [], [payload?.events])

  const togglePlayback = useCallback(() => {
    setIsPlaying((prev) => !prev)
  }, [])

  useEffect(() => {
    if (!isPlaying) return

    const interval = setInterval(() => {
      setCurrentTime((prev) => {
        if (prev >= duration) {
          setIsPlaying(false)
          return duration
        }
        return prev + 1
      })
    }, 100)

    return () => clearInterval(interval)
  }, [isPlaying, duration])

  const visibleEvents = useMemo(() => {
    return events.filter((event) => event.time <= currentTime)
  }, [events, currentTime])

  const eventStats = useMemo(() => {
    const stats = {
      strike: 0,
      hit: 0,
      damage: 0,
      defense: 0,
      total: events.length,
    }

    for (const event of events) {
      if (event.type in stats) {
        stats[event.type as keyof typeof stats]++
      }
    }

    return stats
  }, [events])

  return (
    <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pb-4 pt-6">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-semibold">{title}</h3>
          <div className="flex gap-4 text-sm text-[hsl(var(--muted-foreground))]">
            <span>方案: {planName}</span>
            <span>事件数: {events.length}</span>
            <span>时长: {formatTime(duration)}</span>
          </div>
        </div>
      </div>
      <div className="space-y-4 px-6 pb-6">
        {/* Simulation Info */}
        <div className="grid grid-cols-2 gap-4 rounded-lg bg-[hsl(var(--muted))]/50 p-4">
          <div>
            <div className="text-sm text-[hsl(var(--muted-foreground))]">仿真ID</div>
            <div className="font-mono text-sm">{simulationId}</div>
          </div>
          <div>
            <div className="text-sm text-[hsl(var(--muted-foreground))]">仿真时间</div>
            <div className="text-sm">{simulationTime}</div>
          </div>
        </div>

        {/* Event Statistics */}
        <div className="grid grid-cols-5 gap-2 text-center">
          <div className="rounded bg-sky-950 p-2">
            <Zap className="mx-auto h-6 w-6 text-sky-700" />
            <div className="text-xs text-[hsl(var(--muted-foreground))]">打击</div>
            <div className="text-lg font-bold">{eventStats.strike}</div>
          </div>
          <div className="rounded bg-sky-950 p-2">
            <Target className="mx-auto h-6 w-6 text-sky-600" />
            <div className="text-xs text-[hsl(var(--muted-foreground))]">命中</div>
            <div className="text-lg font-bold">{eventStats.hit}</div>
          </div>
          <div className="rounded bg-sky-900 p-2">
            <Bomb className="mx-auto h-6 w-6 text-sky-300" />
            <div className="text-xs text-[hsl(var(--muted-foreground))]">损伤</div>
            <div className="text-lg font-bold">{eventStats.damage}</div>
          </div>
          <div className="rounded bg-sky-950 p-2">
            <Shield className="mx-auto h-6 w-6 text-sky-500" />
            <div className="text-xs text-[hsl(var(--muted-foreground))]">防御</div>
            <div className="text-lg font-bold">{eventStats.defense}</div>
          </div>
          <div className="rounded bg-slate-950 p-2">
            <Info className="mx-auto h-6 w-6 text-slate-600" />
            <div className="text-xs text-[hsl(var(--muted-foreground))]">总计</div>
            <div className="text-lg font-bold">{eventStats.total}</div>
          </div>
        </div>

        {/* Timeline Control */}
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={togglePlayback}
              className="rounded-md border border-[hsl(var(--border))] p-1.5"
            >
              {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            </button>
            <input
              type="range"
              min="0"
              max={duration}
              value={currentTime}
              onChange={(e) => {
                setCurrentTime(Number(e.target.value))
                setIsPlaying(false)
              }}
              className="flex-1"
            />
            <span className="min-w-[60px] text-right font-mono text-sm">
              {formatTime(currentTime)}
            </span>
          </div>
          <div className="text-center text-xs text-[hsl(var(--muted-foreground))]">
            拖动滑块或点击播放按钮查看事件时间线
          </div>
        </div>

        {/* Event Timeline */}
        <div className="max-h-[500px] space-y-2 overflow-y-auto p-1">
          {visibleEvents.map((event, index) => {
            const style = eventStyles[event.type] || eventStyles.info
            const EventIcon = style.Icon
            const severityStyle = event.severity ? severityStyles[event.severity] : null

            return (
              <div
                key={index}
                className={`flex gap-3 overflow-auto rounded-lg border border-[hsl(var(--border))] p-3 transition-all ${style.bg} ${
                  event.time === currentTime ? "ring-2 ring-sky-500" : ""
                }`}
              >
                <div className="w-16 shrink-0 text-right">
                  <div className="font-mono text-xs text-[hsl(var(--muted-foreground))]">
                    {formatTime(event.time)}
                  </div>
                </div>
                <div className="shrink-0">
                  <EventIcon className="h-6 w-6" style={{ color: style.color }} />
                </div>
                <div className="flex-1">
                  <div className="flex items-center gap-2">
                    <div className="text-sm font-semibold">{event.title}</div>
                    {severityStyle && (
                      <span
                        className={`rounded-full px-2 py-0.5 text-xs ${severityStyle.badge}`}
                      >
                        {severityStyle.label}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 text-sm text-[hsl(var(--muted-foreground))]">
                    {event.description}
                  </div>
                </div>
              </div>
            )
          })}

          {visibleEvents.length === 0 && (
            <div className="py-8 text-center text-[hsl(var(--muted-foreground))]">暂无事件</div>
          )}
        </div>
      </div>
      <SimulationEventControlPanel cardId={cardId} card={card} />
    </div>
  )
}

export const SimulationEventCard = memo(SimulationEventCardComponent)
