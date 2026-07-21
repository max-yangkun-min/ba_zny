import { Clock, Info, Star, Ticket } from "lucide-react"
import type { CardComponentProps } from "../../../lib/card-registry"

interface Attraction {
  name: string
  category: string
  rating: number
  reviewCount: number
  ticketPrice: number
  openTime: string
  duration: string
  highlights: string[]
  tips?: string
}

interface AttractionPayload {
  attractions: Attraction[]
}

export function AttractionCard({ card }: CardComponentProps) {
  const payload = card.payload as AttractionPayload | undefined

  if (!payload || !Array.isArray(payload.attractions)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-red-400 text-sm">景点卡片数据格式错误</p>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-4">
      {card.title && (
        <h3 className="font-semibold text-lg text-zinc-100 mb-4">{card.title}</h3>
      )}
      <div className="space-y-3">
        {payload.attractions.map((attr, index) => (
          <div key={index} className="rounded-lg border border-white/10 p-3">
            <div className="flex justify-between items-start mb-2">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-zinc-200">{attr.name}</span>
                  <span className="px-1.5 py-0.5 bg-sky-500/20 text-sky-400 text-xs rounded">
                    {attr.category}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-sm text-zinc-400 mt-1">
                  <div className="flex items-center gap-1">
                    <Star className="w-3 h-3 text-amber-400 fill-amber-400" />
                    <span>{attr.rating}</span>
                    <span className="text-xs">({attr.reviewCount}评价)</span>
                  </div>
                </div>
              </div>
              <div className="text-right">
                <div className="flex items-center gap-1 text-lg font-bold text-orange-400">
                  <Ticket className="w-4 h-4" />
                  ¥{attr.ticketPrice}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-4 text-sm text-zinc-400 mb-2">
              <div className="flex items-center gap-1">
                <Clock className="w-3 h-3" />
                {attr.openTime}
              </div>
              <span>游玩约{attr.duration}</span>
            </div>
            <div className="flex flex-wrap gap-1 mb-2">
              {attr.highlights.map((h, i) => (
                <span
                  key={i}
                  className="px-2 py-0.5 bg-white/5 text-zinc-400 text-xs rounded"
                >
                  {h}
                </span>
              ))}
            </div>
            {attr.tips && (
              <div className="flex items-start gap-1 text-xs text-zinc-400 bg-white/5 p-2 rounded">
                <Info className="w-3 h-3 mt-0.5 flex-shrink-0" />
                {attr.tips}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
