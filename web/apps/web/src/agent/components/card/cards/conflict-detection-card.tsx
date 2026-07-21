import type { CardComponentProps } from "../../../lib/card-registry"
import { AlertTriangle, MapPin } from "lucide-react"
import { memo } from "react"

interface ConflictItem {
  id: string
  name: string
  lat: number
  lon: number
  severity?: number
  type?: string
  description?: string
}

interface ConflictDetectionPayload {
  conflicts: ConflictItem[]
  description?: string
}

const getSeverityColor = (severity: number): string => {
  if (severity >= 5) return "text-red-400"
  if (severity >= 4) return "text-orange-400"
  if (severity >= 3) return "text-yellow-400"
  if (severity >= 2) return "text-blue-400"
  return "text-gray-400"
}

const getSeverityBgColor = (severity: number): string => {
  if (severity >= 5) return "bg-red-900/30"
  if (severity >= 4) return "bg-orange-900/30"
  if (severity >= 3) return "bg-yellow-900/30"
  if (severity >= 2) return "bg-blue-900/30"
  return "bg-gray-900/30"
}

const getSeverityLabel = (severity: number): string => {
  if (severity >= 5) return "危急"
  if (severity >= 4) return "严重"
  if (severity >= 3) return "中等"
  if (severity >= 2) return "轻微"
  return "最低"
}

function ConflictDetectionCardComponent({ card }: CardComponentProps) {
  const payload = card.payload as ConflictDetectionPayload | undefined
  const conflicts = payload?.conflicts || []
  const description = payload?.description
  const title = card.title || "冲突区域展示"

  const sortedConflicts = [...conflicts].sort((a, b) => (b.severity || 0) - (a.severity || 0))

  return (
    <div className="w-full rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="px-6 pb-4 pt-6">
        <div className="flex items-center gap-2">
          <AlertTriangle className="h-5 w-5 text-amber-500" />
          <span className="text-lg font-semibold">{title}</span>
          <span className="ml-auto text-sm font-normal text-[hsl(var(--muted-foreground))]">
            检测到 {conflicts.length} 个冲突
          </span>
        </div>
      </div>
      <div className="space-y-4 px-6 pb-6">
        {description && (
          <p className="border-l-2 border-amber-500 pl-3 text-sm text-[hsl(var(--muted-foreground))]">
            {description}
          </p>
        )}

        <div className="space-y-3">
          {sortedConflicts.map((conflict) => (
            <div
              key={conflict.id}
              className={`rounded-lg border border-[hsl(var(--border))] p-4 ${getSeverityBgColor(conflict.severity || 1)}`}
            >
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1 space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">{conflict.name}</span>
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-medium ${getSeverityColor(conflict.severity || 1)} ${getSeverityBgColor(conflict.severity || 1)}`}
                    >
                      {getSeverityLabel(conflict.severity || 1)}
                    </span>
                    {conflict.type && (
                      <span className="rounded-full bg-gray-700 px-2 py-0.5 text-xs text-gray-300">
                        {conflict.type}
                      </span>
                    )}
                  </div>

                  {conflict.description && (
                    <p className="text-sm text-[hsl(var(--muted-foreground))]">
                      {conflict.description}
                    </p>
                  )}

                  <div className="flex items-center gap-1 text-xs text-[hsl(var(--muted-foreground))]">
                    <MapPin className="h-3 w-3" />
                    <span>
                      {conflict.lat.toFixed(4)}, {conflict.lon.toFixed(4)}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col items-center">
                  <div
                    className={`text-2xl font-bold ${getSeverityColor(conflict.severity || 1)}`}
                  >
                    {conflict.severity || "-"}
                  </div>
                  <div className="text-xs text-[hsl(var(--muted-foreground))]">严重程度</div>
                </div>
              </div>
            </div>
          ))}
        </div>

        {conflicts.length === 0 && (
          <div className="py-8 text-center text-[hsl(var(--muted-foreground))]">
            <AlertTriangle className="mx-auto mb-2 h-12 w-12 opacity-50" />
            <p>当前分析未检测到冲突</p>
          </div>
        )}
      </div>
    </div>
  )
}

export const ConflictDetectionCard = memo(ConflictDetectionCardComponent)
