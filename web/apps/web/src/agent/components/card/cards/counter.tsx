import { useMemo } from "react"
import { useCardState } from "../../../hooks/use-card-state"
import type { CardComponentProps } from "../../../lib/card-registry"

interface CounterPayload {
  initialValue: number
}

export function Counter(props: CardComponentProps) {
  const payload = props.card.payload as CounterPayload | undefined

  const cardId = useMemo(() => `counter-${props.card.id}`, [props.card.id])

  const [count, setCount] = useCardState(cardId, payload?.initialValue || 0)

  return (
    <div className="rounded-lg border border-white/10 bg-white/5 p-4 flex flex-col">
      <p className="text-sm text-zinc-200">
        计数: <span className="font-semibold text-sky-400">{count}</span>
      </p>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => setCount(count + 1)}
          className="rounded-md bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500 transition-colors"
        >
          增加
        </button>
        <button
          type="button"
          onClick={() => setCount(count - 1)}
          className="rounded-md bg-zinc-700 px-3 py-1 text-xs font-medium text-zinc-200 hover:bg-zinc-600 transition-colors"
        >
          减少
        </button>
      </div>
    </div>
  )
}
