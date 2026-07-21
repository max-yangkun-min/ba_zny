import type { CardComponentProps } from "../../../lib/card-registry"
import { Calendar, MapPin, Wallet } from "lucide-react"

interface DailyPlan {
  day: number
  date: string
  activities: string[]
}

interface TravelItineraryPayload {
  destination: string
  duration: string
  startDate: string
  endDate: string
  dailyPlan: DailyPlan[]
  totalBudget: number
  currency: string
}

export function TravelItineraryCard({ card }: CardComponentProps) {
  const payload = card.payload as TravelItineraryPayload | undefined

  if (!payload || !Array.isArray(payload.dailyPlan)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-sm text-red-400">旅行行程卡片数据格式错误：需要 dailyPlan 数组</p>
      </div>
    )
  }

  const formatCurrency = (amount: number, currency: string) => {
    if (currency === "CNY") {
      return `¥${amount.toLocaleString()}`
    }
    return `${currency} ${amount.toLocaleString()}`
  }

  return (
    <div className="rounded-lg border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-4 shadow-sm">
      {card.title && (
        <h3 className="mb-4 text-lg font-semibold text-[hsl(var(--foreground))]">{card.title}</h3>
      )}

      {/* 行程概览 */}
      <div className="mb-4 flex flex-wrap gap-4 rounded-lg bg-[hsl(var(--secondary)/0.3)] p-3">
        <div className="flex items-center gap-2">
          <MapPin className="h-4 w-4 text-[hsl(var(--primary))]" />
          <span className="text-sm font-medium">{payload.destination}</span>
        </div>
        <div className="flex items-center gap-2">
          <Calendar className="h-4 w-4 text-[hsl(var(--primary))]" />
          <span className="text-sm">
            {payload.duration} ({payload.startDate} - {payload.endDate})
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Wallet className="h-4 w-4 text-[hsl(var(--primary))]" />
          <span className="text-sm">
            预算: {formatCurrency(payload.totalBudget, payload.currency)}
          </span>
        </div>
      </div>

      {/* 每日行程 */}
      <div className="space-y-3">
        {payload.dailyPlan.map((day) => (
          <div
            key={day.day}
            className="rounded-lg border border-[hsl(var(--border))] p-3 transition-shadow hover:shadow-sm"
          >
            <div className="mb-2 flex items-center gap-2">
              <span className="rounded bg-[hsl(var(--primary))] px-2 py-1 text-xs font-medium text-[hsl(var(--primary-foreground))]">
                Day {day.day}
              </span>
              <span className="text-sm text-[hsl(var(--muted-foreground))]">{day.date}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              {day.activities.map((activity, index) => (
                <span
                  key={index}
                  className="rounded bg-[hsl(var(--secondary))] px-2 py-1 text-sm text-[hsl(var(--secondary-foreground))]"
                >
                  {activity}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
