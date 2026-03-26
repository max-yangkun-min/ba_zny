import { MapPin, Star } from "lucide-react"
import type { CardComponentProps } from "../../../lib/card-registry"

interface Hotel {
  name: string
  star: number
  location: string
  rating: number
  reviewCount: number
  pricePerNight: number
  facilities: string[]
  breakfast?: string
}

interface HotelPayload {
  hotels: Hotel[]
}

export function HotelCard({ card }: CardComponentProps) {
  const payload = card.payload as HotelPayload | undefined

  if (!payload || !Array.isArray(payload.hotels)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-red-400 text-sm">酒店卡片数据格式错误</p>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-4">
      {card.title && (
        <h3 className="font-semibold text-lg text-zinc-100 mb-4">{card.title}</h3>
      )}
      <div className="space-y-3">
        {payload.hotels.map((hotel, index) => (
          <div key={index} className="rounded-lg border border-white/10 p-3">
            <div className="flex justify-between items-start mb-2">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-zinc-200">{hotel.name}</span>
                  <span className="px-1.5 py-0.5 bg-amber-500/20 text-amber-400 text-xs rounded">
                    {hotel.star}星
                  </span>
                </div>
                <div className="flex items-center gap-1 text-sm text-zinc-400 mt-1">
                  <MapPin className="w-3 h-3" />
                  {hotel.location}
                </div>
              </div>
              <div className="text-right">
                <div className="text-lg font-bold text-orange-400">
                  ¥{hotel.pricePerNight}
                  <span className="text-xs font-normal text-zinc-500">/晚</span>
                </div>
                {hotel.breakfast && (
                  <span className="text-xs text-emerald-400">{hotel.breakfast}</span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 mb-2">
              <div className="flex items-center gap-1">
                <Star className="w-3 h-3 text-amber-400 fill-amber-400" />
                <span className="text-sm font-medium text-zinc-200">{hotel.rating}</span>
              </div>
              <span className="text-xs text-zinc-500">({hotel.reviewCount}条评价)</span>
            </div>
            <div className="flex flex-wrap gap-1">
              {hotel.facilities.map((f, i) => (
                <span
                  key={i}
                  className="px-2 py-0.5 bg-white/5 text-zinc-400 text-xs rounded"
                >
                  {f}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
