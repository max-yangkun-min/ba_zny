import { MapPin, Star, Wallet } from "lucide-react"
import type { CardComponentProps } from "../../../lib/card-registry"

interface Destination {
  name: string
  country: string
  bestSeason?: string
  description?: string
  highlights?: string[]
  avgBudget?: number
  budget?: string
  rating?: number
}

interface DestinationPayload {
  destinations: Destination[]
}

export function DestinationCard({ card }: CardComponentProps) {
  const payload = card.payload as DestinationPayload | undefined

  if (!payload || !Array.isArray(payload.destinations)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-red-400 text-sm">目的地卡片数据格式错误</p>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-4">
      {card.title && (
        <h3 className="font-semibold text-lg text-zinc-100 mb-4">{card.title}</h3>
      )}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {payload.destinations.map((dest, index) => (
          <div key={index} className="rounded-lg border border-white/10 p-3">
            <div className="flex justify-between items-start mb-2">
              <div className="flex items-center gap-2">
                <MapPin className="w-4 h-4 text-sky-400" />
                <span className="font-medium text-zinc-200">{dest.name}</span>
                <span className="text-xs text-zinc-500">{dest.country}</span>
              </div>
              {dest.rating != null && (
                <div className="flex items-center gap-1">
                  <Star className="w-3 h-3 text-amber-400 fill-amber-400" />
                  <span className="text-sm text-zinc-300">{dest.rating}</span>
                </div>
              )}
            </div>
            {dest.description && (
              <p className="text-xs text-zinc-400 mb-2">{dest.description}</p>
            )}
            <div className="flex flex-wrap gap-1 mb-2">
              {(dest.highlights ?? []).map((h, i) => (
                <span
                  key={i}
                  className="px-2 py-0.5 bg-white/5 text-zinc-400 text-xs rounded"
                >
                  {h}
                </span>
              ))}
            </div>
            <div className="flex justify-between text-sm text-zinc-400">
              {dest.bestSeason && <span>最佳季节: {dest.bestSeason}</span>}
              {(dest.avgBudget || dest.budget) && (
                <div className="flex items-center gap-1">
                  <Wallet className="w-3 h-3" />
                  <span>{dest.avgBudget ? `约¥${dest.avgBudget}` : dest.budget}</span>
                </div>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
