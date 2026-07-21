import { Info, MapPin, Star, Utensils } from "lucide-react"
import type { CardComponentProps } from "../../../lib/card-registry"

interface Restaurant {
  name: string
  category: string
  rating: number
  avgPrice?: number
  priceRange?: string
  location?: string
  specialty?: string[]
  specialties?: string[]
  tips?: string
}

interface RestaurantPayload {
  restaurants: Restaurant[]
}

export function RestaurantCard({ card }: CardComponentProps) {
  const payload = card.payload as RestaurantPayload | undefined

  if (!payload || !Array.isArray(payload.restaurants)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-red-400 text-sm">美食卡片数据格式错误</p>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-4">
      {card.title && (
        <h3 className="font-semibold text-lg text-zinc-100 mb-4">{card.title}</h3>
      )}
      <div className="space-y-3">
        {payload.restaurants.map((rest, index) => (
          <div key={index} className="rounded-lg border border-white/10 p-3">
            <div className="flex justify-between items-start mb-2">
              <div>
                <div className="flex items-center gap-2">
                  <Utensils className="w-4 h-4 text-sky-400" />
                  <span className="font-medium text-zinc-200">{rest.name}</span>
                  <span className="px-1.5 py-0.5 bg-orange-500/20 text-orange-400 text-xs rounded">
                    {rest.category}
                  </span>
                </div>
                <div className="flex items-center gap-1 text-sm text-zinc-400 mt-1">
                  <MapPin className="w-3 h-3" />
                  {rest.location}
                </div>
              </div>
              <div className="text-right">
                <div className="flex items-center gap-1">
                  <Star className="w-3 h-3 text-amber-400 fill-amber-400" />
                  <span className="font-medium text-zinc-200">{rest.rating}</span>
                </div>
                {(rest.avgPrice || rest.priceRange) && (
                  <div className="text-sm text-zinc-400">
                    {rest.avgPrice ? `人均¥${rest.avgPrice}` : rest.priceRange}
                  </div>
                )}
              </div>
            </div>
            <div className="mb-2">
              <span className="text-xs text-zinc-500">推荐菜品:</span>
              <div className="flex flex-wrap gap-1 mt-1">
                {(rest.specialty ?? rest.specialties ?? []).map((s, i) => (
                  <span
                    key={i}
                    className="px-2 py-0.5 bg-white/5 text-zinc-400 text-xs rounded"
                  >
                    {s}
                  </span>
                ))}
              </div>
            </div>
            {rest.tips && (
              <div className="flex items-start gap-1 text-xs text-zinc-400 bg-white/5 p-2 rounded">
                <Info className="w-3 h-3 mt-0.5 flex-shrink-0" />
                {rest.tips}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
