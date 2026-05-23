import { MapPin, Navigation } from "lucide-react"
import { useMemo } from "react"
import type { CardComponentProps } from "../../../lib/card-registry"
import { cn } from "../../../lib/utils"

// TODO: Leaflet map integration can be added later for interactive map rendering.
// This initial version renders map data (units, regions, strikes) as formatted tables.

interface Unit {
  name: string
  type: "plane" | "ship" | "ground" | "missile" | "radar" | "base"
  lat: number
  lon: number
  side: "red" | "blue" | "neutral"
}

interface Region {
  points: Array<{
    lat: number
    lon: number
  }>
  label?: string
}

interface Strike {
  from: {
    lat: number
    lon: number
  }
  to: {
    lat: number
    lon: number
  }
  color?: "red" | "blue"
  label?: string
}

interface MapCardPayload {
  focusPoint?: {
    lat: number
    lon: number
  }
  zoomLevel?: number
  units?: Unit[]
  regions?: Region[]
  strikes?: Strike[]
}

const sideLabel: Record<string, string> = {
  red: "红方",
  blue: "蓝方",
  neutral: "中立",
}

const sideColor: Record<string, string> = {
  red: "text-red-400",
  blue: "text-sky-400",
  neutral: "text-zinc-400",
}

const sideDot: Record<string, string> = {
  red: "bg-red-500",
  blue: "bg-sky-500",
  neutral: "bg-zinc-500",
}

const typeLabel: Record<string, string> = {
  plane: "飞机",
  ship: "舰船",
  ground: "地面",
  missile: "导弹",
  radar: "雷达",
  base: "基地",
}

export function MapCard({ card }: CardComponentProps) {
  const payload = card.payload as MapCardPayload | undefined
  const title = card.title || "战术地图"

  const focusPoint = payload?.focusPoint || { lat: 0, lon: 0 }
  const zoomLevel = payload?.zoomLevel || 8
  const units = payload?.units || []
  const regions = payload?.regions || []
  const strikes = payload?.strikes || []

  const unitsByGroup = useMemo(() => {
    const groups: Record<string, Unit[]> = { red: [], blue: [], neutral: [] }
    for (const unit of units) {
      const side = unit.side || "neutral"
      if (!groups[side]) groups[side] = []
      groups[side].push(unit)
    }
    return groups
  }, [units])

  return (
    <div className="rounded-lg border border-white/10 bg-white/5">
      {/* Header */}
      <div className="p-4 border-b border-white/10">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MapPin className="w-5 h-5 text-sky-400" />
            <h3 className="font-semibold text-lg text-zinc-100">{title}</h3>
          </div>
          <div className="flex gap-4 text-sm text-zinc-400">
            <span>单位数: {units.length}</span>
            <span>
              中心点: {focusPoint.lat.toFixed(2)}, {focusPoint.lon.toFixed(2)}
            </span>
            <span>缩放: {zoomLevel}</span>
          </div>
        </div>
      </div>

      <div className="p-4 space-y-4">
        {/* Units by side */}
        {units.length > 0 && (
          <div>
            <h4 className="text-sm font-semibold text-zinc-200 mb-2">作战单位</h4>

            {/* Side summary */}
            <div className="flex gap-4 mb-3 text-sm">
              {(["blue", "red", "neutral"] as const).map((side) => {
                const count = unitsByGroup[side]?.length || 0
                if (count === 0) return null
                return (
                  <div key={side} className="flex items-center gap-2">
                    <div className={cn("w-3 h-3 rounded", sideDot[side])} />
                    <span className="text-zinc-300">
                      {sideLabel[side]}: {count}
                    </span>
                  </div>
                )
              })}
            </div>

            {/* Unit table */}
            <div className="overflow-x-auto">
              <table className="w-full text-sm border-collapse">
                <thead>
                  <tr className="border-b border-white/10">
                    <th className="text-left p-2 text-zinc-400">名称</th>
                    <th className="text-left p-2 text-zinc-400">类型</th>
                    <th className="text-left p-2 text-zinc-400">阵营</th>
                    <th className="text-right p-2 text-zinc-400">纬度</th>
                    <th className="text-right p-2 text-zinc-400">经度</th>
                  </tr>
                </thead>
                <tbody>
                  {units.map((unit, i) => (
                    <tr key={i} className="border-b border-white/5">
                      <td className="p-2 text-zinc-200">{unit.name}</td>
                      <td className="p-2 text-zinc-300">{typeLabel[unit.type] || unit.type}</td>
                      <td className={cn("p-2 font-medium", sideColor[unit.side])}>
                        {sideLabel[unit.side] || unit.side}
                      </td>
                      <td className="p-2 text-right text-zinc-300 font-mono text-xs">
                        {unit.lat.toFixed(3)}
                      </td>
                      <td className="p-2 text-right text-zinc-300 font-mono text-xs">
                        {unit.lon.toFixed(3)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Regions */}
        {regions.length > 0 && (
          <div>
            <h4 className="text-sm font-semibold text-zinc-200 mb-2">区域</h4>
            <div className="space-y-2">
              {regions.map((region, i) => (
                <div
                  key={i}
                  className="rounded border border-white/10 p-3 bg-white/5"
                >
                  <div className="flex items-center gap-2 mb-1">
                    <div className="w-3 h-3 rounded bg-sky-500/50 border border-sky-500" />
                    <span className="font-medium text-zinc-200">
                      {region.label || `区域 ${i + 1}`}
                    </span>
                    <span className="text-xs text-zinc-500">({region.points.length} 个顶点)</span>
                  </div>
                  <div className="text-xs text-zinc-400 font-mono">
                    {region.points
                      .map((p) => `(${p.lat.toFixed(2)}, ${p.lon.toFixed(2)})`)
                      .join(" → ")}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Strikes */}
        {strikes.length > 0 && (
          <div>
            <h4 className="text-sm font-semibold text-zinc-200 mb-2">打击线路</h4>
            <div className="space-y-2">
              {strikes.map((strike, i) => {
                const color = strike.color || "red"
                return (
                  <div
                    key={i}
                    className="rounded border border-white/10 p-3 bg-white/5 flex items-center gap-3"
                  >
                    <Navigation
                      className={cn(
                        "w-4 h-4 flex-shrink-0",
                        color === "red" ? "text-red-400" : "text-sky-400",
                      )}
                    />
                    <div className="flex-1 text-sm">
                      <span className="font-medium text-zinc-200">
                        {strike.label || `打击 ${i + 1}`}
                      </span>
                      <span className="text-zinc-500 mx-2">|</span>
                      <span className="text-zinc-400 font-mono text-xs">
                        ({strike.from.lat.toFixed(3)}, {strike.from.lon.toFixed(3)})
                      </span>
                      <span className="text-zinc-500 mx-1">→</span>
                      <span className="text-zinc-400 font-mono text-xs">
                        ({strike.to.lat.toFixed(3)}, {strike.to.lon.toFixed(3)})
                      </span>
                    </div>
                    <span
                      className={cn(
                        "text-xs px-2 py-0.5 rounded",
                        color === "red"
                          ? "bg-red-500/20 text-red-400"
                          : "bg-sky-500/20 text-sky-400",
                      )}
                    >
                      {color === "red" ? "红方" : "蓝方"}
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        {units.length === 0 && regions.length === 0 && strikes.length === 0 && (
          <div className="text-center text-zinc-500 py-8">暂无地图数据</div>
        )}
      </div>
    </div>
  )
}
