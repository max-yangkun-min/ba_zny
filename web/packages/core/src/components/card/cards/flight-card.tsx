import { Clock, Plane } from "lucide-react"
import type { CardComponentProps } from "../../../lib/card-registry"

interface Flight {
  flightNo: string
  airline: string
  departure: {
    city: string
    airport: string
    time: string
  }
  arrival: {
    city: string
    airport: string
    time: string
  }
  duration: string
  price: number
  discount?: string
}

interface FlightPayload {
  flights: Flight[]
}

export function FlightCard({ card }: CardComponentProps) {
  const payload = card.payload as FlightPayload | undefined

  if (!payload || !Array.isArray(payload.flights)) {
    return (
      <div className="rounded-md border border-red-500/50 bg-red-500/10 p-4">
        <p className="text-red-400 text-sm">航班卡片数据格式错误</p>
      </div>
    )
  }

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-4">
      {card.title && (
        <h3 className="font-semibold text-lg text-zinc-100 mb-4">{card.title}</h3>
      )}
      <div className="space-y-3">
        {payload.flights.map((flight, index) => (
          <div key={index} className="rounded-lg border border-white/10 p-3">
            <div className="flex justify-between items-center mb-2">
              <div className="flex items-center gap-2">
                <Plane className="w-4 h-4 text-sky-400" />
                <span className="font-medium text-zinc-200">{flight.flightNo}</span>
                <span className="text-sm text-zinc-400">{flight.airline}</span>
              </div>
              <div className="text-right">
                <span className="text-lg font-bold text-orange-400">
                  ¥{flight.price}
                </span>
                {flight.discount && (
                  <span className="ml-2 text-xs text-orange-400">{flight.discount}</span>
                )}
              </div>
            </div>
            <div className="flex items-center justify-between">
              <div className="text-center">
                <div className="text-lg font-medium text-zinc-100">
                  {flight.departure.time}
                </div>
                <div className="text-sm text-zinc-400">{flight.departure.city}</div>
                <div className="text-xs text-zinc-500">{flight.departure.airport}</div>
              </div>
              <div className="flex-1 flex flex-col items-center px-4">
                <div className="flex items-center gap-1 text-xs text-zinc-400">
                  <Clock className="w-3 h-3" />
                  {flight.duration}
                </div>
                <div className="w-full h-px bg-white/10 my-1 relative">
                  <div className="absolute right-0 top-1/2 -translate-y-1/2 w-0 h-0 border-t-4 border-t-transparent border-b-4 border-b-transparent border-l-4 border-l-zinc-500" />
                </div>
              </div>
              <div className="text-center">
                <div className="text-lg font-medium text-zinc-100">
                  {flight.arrival.time}
                </div>
                <div className="text-sm text-zinc-400">{flight.arrival.city}</div>
                <div className="text-xs text-zinc-500">{flight.arrival.airport}</div>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
