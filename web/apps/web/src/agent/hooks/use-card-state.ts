import { useCallback, useEffect, useState } from "react"
import { useCardStateStore } from "../stores/card-state-store"

export function useCardState<T>(
  cardId: string,
  initialValue: T,
): [T, (value: T | ((prev: T) => T)) => void] {
  const getCardState = useCardStateStore((state) => state.getCardState)
  const setCardState = useCardStateStore((state) => state.setCardState)

  const storedValue = getCardState<T>(cardId)
  const [state, setStateInternal] = useState<T>(storedValue ?? initialValue)

  useEffect(() => {
    if (storedValue === undefined) {
      setCardState(cardId, initialValue)
    }
  }, [cardId, initialValue, storedValue, setCardState])

  const setState = useCallback(
    (value: T | ((prev: T) => T)) => {
      setStateInternal((prevState) => {
        const newValue = typeof value === "function" ? (value as (prev: T) => T)(prevState) : value
        setCardState(cardId, newValue)
        return newValue
      })
    },
    [cardId, setCardState],
  )

  return [state, setState]
}
